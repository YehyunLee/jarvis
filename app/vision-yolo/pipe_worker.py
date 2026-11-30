"""
Model service over PRIVATE PIPES — no port, no web server.

The Node backend starts this as its own child process and talks to it on two
inherited file descriptors (fd 3: Node -> Python, fd 4: Python -> Node), so
nothing else on the machine can reach it. The model app in main.py runs
unchanged inside this process: each request is handed straight to its ASGI app.

Frame: [u32 header length][JSON header][u32 body length][body bytes]
  Node -> Python
    {"t":"req","id",method,path,query,headers}  + body      one HTTP-style call
    {"t":"ws_open","id",path,query}                        open a stream (/ws, /wake)
    {"t":"ws_send","id","binary":bool}          + data     message into a stream
    {"t":"ws_close","id"}
  Python -> Node
    {"t":"ready"}                                          models warmed up
    {"t":"res","id",status,headers}             + body
    {"t":"ws_open_ok","id"} / {"t":"ws_msg","id","binary"} + data / {"t":"ws_closed","id","code"}
"""

import asyncio
import json
import os
import struct
import sys
import threading

os.chdir(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.getcwd())

from main import app  # noqa: E402  (the unchanged model app)

IN_FD, OUT_FD = 3, 4
_out = os.fdopen(OUT_FD, "wb", buffering=0)
_out_lock = threading.Lock()


def emit(header: dict, body: bytes = b"") -> None:
    h = json.dumps(header).encode()
    with _out_lock:
        _out.write(struct.pack(">I", len(h)) + h + struct.pack(">I", len(body)) + body)


def _read_exact(f, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = f.read(n - len(buf))
        if not chunk:
            raise EOFError
        buf += chunk
    return buf


def reader(loop: asyncio.AbstractEventLoop, inbox: "asyncio.Queue") -> None:
    """Blocking reads on fd 3 in a thread → frames onto the event loop."""
    f = os.fdopen(IN_FD, "rb", buffering=0)
    try:
        while True:
            (hl,) = struct.unpack(">I", _read_exact(f, 4))
            header = json.loads(_read_exact(f, hl))
            (bl,) = struct.unpack(">I", _read_exact(f, 4))
            body = _read_exact(f, bl) if bl else b""
            loop.call_soon_threadsafe(inbox.put_nowait, (header, body))
    except (EOFError, OSError):
        loop.call_soon_threadsafe(inbox.put_nowait, None)  # parent went away


def _scope(kind: str, header: dict) -> dict:
    path = header.get("path", "/")
    return {
        "type": kind,
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": header.get("method", "GET"),
        "scheme": "ws" if kind == "websocket" else "http",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": (header.get("query") or "").encode(),
        "headers": [(k.lower().encode(), str(v).encode()) for k, v in (header.get("headers") or {}).items()],
        "client": ("pipe", 0),
        "server": ("pipe", 0),
        "subprotocols": [],
    }


async def handle_http(header: dict, body: bytes) -> None:
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.Event().wait()  # never disconnects mid-call

    status, headers, chunks = 500, {}, []

    async def send(msg):
        nonlocal status, headers
        if msg["type"] == "http.response.start":
            status = msg["status"]
            headers = {k.decode(): v.decode() for k, v in msg.get("headers", [])}
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))

    try:
        await app(_scope("http", header), receive, send)
    except Exception as e:  # report, don't die
        status, headers, chunks = 500, {"content-type": "application/json"}, [json.dumps({"error": str(e)}).encode()]
    emit({"t": "res", "id": header["id"], "status": status, "headers": headers}, b"".join(chunks))


sockets: "dict[int, asyncio.Queue]" = {}


async def handle_ws(header: dict) -> None:
    sid = header["id"]
    q: asyncio.Queue = asyncio.Queue()
    sockets[sid] = q
    await q.put({"type": "websocket.connect"})

    async def send(msg):
        t = msg["type"]
        if t == "websocket.accept":
            emit({"t": "ws_open_ok", "id": sid})
        elif t == "websocket.send":
            if msg.get("bytes") is not None:
                emit({"t": "ws_msg", "id": sid, "binary": True}, msg["bytes"])
            else:
                emit({"t": "ws_msg", "id": sid, "binary": False}, (msg.get("text") or "").encode())
        elif t == "websocket.close":
            emit({"t": "ws_closed", "id": sid, "code": msg.get("code", 1000)})

    try:
        await app(_scope("websocket", header), q.get, send)
    except Exception:
        pass
    finally:
        sockets.pop(sid, None)
        emit({"t": "ws_closed", "id": sid, "code": 1000})


async def lifespan_startup() -> None:
    """Run the app's startup hooks (model warm-up) exactly like a server would."""
    q: asyncio.Queue = asyncio.Queue()
    done = asyncio.Event()
    await q.put({"type": "lifespan.startup"})

    async def send(msg):
        if msg["type"] in ("lifespan.startup.complete", "lifespan.startup.failed"):
            done.set()

    asyncio.ensure_future(app({"type": "lifespan", "asgi": {"version": "3.0"}}, q.get, send))
    await done.wait()


async def main() -> None:
    loop = asyncio.get_running_loop()
    inbox: asyncio.Queue = asyncio.Queue()
    threading.Thread(target=reader, args=(loop, inbox), daemon=True).start()
    await lifespan_startup()
    emit({"t": "ready"})
    print("[pipe] model service ready on private pipes (no port)", file=sys.stderr, flush=True)
    while True:
        item = await inbox.get()
        if item is None:
            return  # parent closed the pipe: exit with it
        header, body = item
        t = header.get("t")
        if t == "req":
            asyncio.ensure_future(handle_http(header, body))
        elif t == "ws_open":
            asyncio.ensure_future(handle_ws(header))
        elif t == "ws_send":
            q = sockets.get(header["id"])
            if q:
                await q.put({"type": "websocket.receive", **({"bytes": body} if header.get("binary") else {"text": body.decode()})})
        elif t == "ws_close":
            q = sockets.get(header["id"])
            if q:
                await q.put({"type": "websocket.disconnect", "code": 1000})


if __name__ == "__main__":
    asyncio.run(main())
