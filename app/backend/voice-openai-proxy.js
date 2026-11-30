/**
 * Browser cannot set Authorization on WebSocket — proxy OpenAI Realtime.
 * Client protocol: first JSON message { type:"auth", apiKey, model? }
 * then raw OpenAI Realtime JSON frames both ways.
 */

const WebSocket = require("ws");

const DEFAULT_MODEL = "gpt-4o-realtime-preview";

function attachOpenAIVoiceProxy(wss) {
  wss.on("connection", (clientWs) => {
    let upstream = null;
    let authed = false;
    const pending = [];

    const fail = (msg) => {
      try {
        clientWs.send(JSON.stringify({ type: "proxy.error", error: msg }));
      } catch {
        /* ignore */
      }
      try {
        clientWs.close();
      } catch {
        /* ignore */
      }
      if (upstream) {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
      }
    };

    clientWs.on("message", (raw) => {
      const text = raw.toString();

      if (!authed) {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return fail("auth message must be JSON");
        }
        if (msg.type !== "auth" || !msg.apiKey) {
          return fail("send { type:\"auth\", apiKey } first");
        }
        const model = (msg.model || DEFAULT_MODEL).trim();
        const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
        upstream = new WebSocket(url, {
          headers: {
            Authorization: `Bearer ${msg.apiKey.trim()}`,
            "OpenAI-Beta": "realtime=v1",
          },
        });

        upstream.on("open", () => {
          authed = true;
          for (const p of pending) upstream.send(p);
          pending.length = 0;
          try {
            clientWs.send(JSON.stringify({ type: "proxy.ready" }));
          } catch {
            /* ignore */
          }
        });

        upstream.on("message", (data) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data.toString());
        });

        upstream.on("close", () => {
          try {
            clientWs.close();
          } catch {
            /* ignore */
          }
        });

        upstream.on("error", (err) => {
          console.error("[voice/openai] upstream:", err.message);
          fail(err.message || "OpenAI upstream error");
        });
        return;
      }

      if (upstream && upstream.readyState === WebSocket.OPEN) {
        upstream.send(text);
      } else {
        pending.push(text);
      }
    });

    clientWs.on("close", () => {
      if (upstream) {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
      }
    });

    clientWs.on("error", (err) => {
      console.error("[voice/openai] client:", err.message);
    });
  });
}

module.exports = { attachOpenAIVoiceProxy };
