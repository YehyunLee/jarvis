/**
 * The phone's task browser — real WebView tabs the Mac's browser subagents drive,
 * from inside this app (load, read, run script, back, tap, type), the same jobs the
 * desktop app's task browser does. One tab per subagent, labelled with its task #.
 */

import React, { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, ScrollView } from "react-native";
import { WebView, type WebViewHandle, type WebViewMessageEvent } from "./WebView";

type Tab = { id: string; uri: string; title: string; by: number | null };
export type TaskBrowserHandle = { op: (op: string, args: Record<string, any>) => Promise<unknown> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// a new tab's first page. Not `about:blank`: react-native-webview hands non-http URIs
// to WKWebView's file loader, which throws on about:blank and crashes the app
const BLANK = '<html><body style="background:#02080c"></body></html>';
const sourceFor = (uri: string) => (/^https?:/i.test(uri) ? { uri } : { html: BLANK });

export const TaskBrowser = forwardRef<TaskBrowserHandle, { visible: boolean; onShow: (v: boolean) => void }>(function TaskBrowser({ visible, onShow }, ref) {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const views = useRef(new Map<string, WebViewHandle | null>());
  const state = useRef(new Map<string, { url: string; title: string; loaded?: () => void }>());
  const evals = useRef(new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>());
  const nextTab = useRef(1);
  const nextEval = useRef(1);

  const inject = (id: string, js: string) => {
    const v = views.current.get(id);
    if (!v) throw new Error(`no tab ${id}`);
    v.injectJavaScript(js);
  };

  const evaluate = (id: string, script: string, timeoutMs = 20000) => {
    const cid = nextEval.current++;
    return new Promise<unknown>((resolve, reject) => {
      const t = setTimeout(() => (evals.current.delete(cid), reject(new Error("script timed out"))), timeoutMs);
      evals.current.set(cid, { resolve: (v) => (clearTimeout(t), resolve(v)), reject: (e) => (clearTimeout(t), reject(e)) });
      inject(
        id,
        `(async function(){try{var r=await (${script});window.ReactNativeWebView.postMessage(JSON.stringify({__eval:${cid},ok:true,result:r}))}` +
          `catch(e){window.ReactNativeWebView.postMessage(JSON.stringify({__eval:${cid},ok:false,error:String(e&&e.message||e)}))}})();true;`
      );
    });
  };

  useImperativeHandle(ref, () => ({
    async op(op, a) {
      const id = a.id != null ? String(a.id) : "";
      switch (op) {
        case "health":
          return { ok: true, tabs: tabs.length };
        case "open": {
          const nid = String(nextTab.current++);
          state.current.set(nid, { url: "about:blank", title: "starting…" });
          setTabs((t) => [...t, { id: nid, uri: "about:blank", title: "starting…", by: (a.by as number) ?? null }]);
          setActive(nid);
          onShow(true);
          await sleep(300); // let the WebView mount
          return { id: nid };
        }
        case "goto": {
          const s = state.current.get(id);
          if (!s) throw new Error(`no tab ${id}`);
          const done = new Promise<void>((resolve) => (s.loaded = resolve));
          setTabs((t) => t.map((x) => (x.id === id ? { ...x, uri: String(a.url) } : x)));
          const ok = await Promise.race([done.then(() => true), sleep(Number(a.timeout_ms) || 20000).then(() => false)]);
          return { ok, error: ok ? null : "timed out", url: state.current.get(id)?.url, title: state.current.get(id)?.title };
        }
        case "eval":
          return { result: await evaluate(id, String(a.script)) };
        case "back":
          views.current.get(id)?.goBack();
          await sleep(800);
          return { ok: true, url: state.current.get(id)?.url };
        case "info":
          return { url: state.current.get(id)?.url, title: state.current.get(id)?.title };
        case "click": // a tap at page coordinates (the element there gets a real click)
          await evaluate(id, `(function(){var el=document.elementFromPoint(${Number(a.x)},${Number(a.y)});if(el){el.focus&&el.focus();el.click();}return !!el})()`);
          return { ok: true };
        case "type":
          await evaluate(
            id,
            `(function(){var el=document.activeElement;if(!el)return false;var t=${JSON.stringify(String(a.text || ""))};` +
              `if("value" in el){el.value+=t;el.dispatchEvent(new Event("input",{bubbles:true}));}else{document.execCommand("insertText",false,t)}return true})()`
          );
          return { ok: true };
        case "screenshot":
          throw new Error("screenshots aren't available in the phone task browser yet");
        case "focus":
          if (!state.current.has(id)) throw new Error(`no tab ${id}`);
          setActive(id);
          onShow(true);
          return { ok: true };
        case "close":
          state.current.delete(id);
          views.current.delete(id);
          setTabs((t) => {
            const rest = t.filter((x) => x.id !== id);
            if (!rest.length) onShow(false);
            setActive((cur) => (cur === id ? rest[rest.length - 1]?.id ?? null : cur));
            return rest;
          });
          return { ok: true };
        default:
          throw new Error(`unknown op ${op}`);
      }
    },
  }));

  const onMessage = (id: string) => (e: WebViewMessageEvent) => {
    let m: any;
    try {
      m = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (m && typeof m.__eval === "number") {
      const w = evals.current.get(m.__eval);
      if (!w) return;
      evals.current.delete(m.__eval);
      m.ok ? w.resolve(m.result) : w.reject(new Error(m.error));
    }
  };

  return (
    <View style={[styles.pane, !visible && styles.hidden]} pointerEvents={visible ? "auto" : "none"}>
      <View style={styles.strip}>
        <Text style={styles.label}>TASK BROWSER</Text>
        <ScrollView horizontal style={{ flex: 1 }}>
          {tabs.map((t) => (
            <Pressable key={t.id} onPress={() => setActive(t.id)} style={[styles.tab, t.id === active && styles.tabOn]}>
              <Text numberOfLines={1} style={styles.tabText}>
                {t.title}
                {t.by ? `  #${t.by}` : ""}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <Pressable onPress={() => onShow(false)} style={styles.hide}>
          <Text style={styles.tabText}>⇥</Text>
        </Pressable>
      </View>
      {tabs.map((t) => (
        <WebView
          key={t.id}
          ref={(r) => {
            views.current.set(t.id, r);
          }}
          style={[styles.web, t.id !== active && styles.hidden]}
          source={sourceFor(t.uri)}
          originWhitelist={["*"]}
          incognito={false}
          setSupportMultipleWindows={false}
          onMessage={onMessage(t.id)}
          onNavigationStateChange={(n: { url: string; title?: string }) => {
            const s = state.current.get(t.id);
            if (s) Object.assign(s, { url: n.url, title: n.title || n.url });
            setTabs((all) => all.map((x) => (x.id === t.id ? { ...x, title: n.title || x.title } : x)));
          }}
          onLoadEnd={() => state.current.get(t.id)?.loaded?.()}
        />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  pane: { position: "absolute", top: 0, right: 0, bottom: 0, width: "88%", backgroundColor: "#02080c", borderLeftWidth: 1, borderLeftColor: "rgba(0,255,247,0.3)" },
  hidden: { display: "none" },
  strip: { height: 44, flexDirection: "row", alignItems: "center", borderBottomWidth: 1, borderBottomColor: "rgba(0,255,247,0.25)", paddingTop: 0 },
  label: { color: "#00fff7", fontSize: 10, letterSpacing: 2, paddingHorizontal: 10, fontFamily: "Menlo" },
  tab: { paddingHorizontal: 10, height: 44, justifyContent: "center", opacity: 0.6, maxWidth: 180 },
  tabOn: { opacity: 1, backgroundColor: "rgba(0,255,247,0.08)", borderBottomWidth: 2, borderBottomColor: "#00fff7" },
  tabText: { color: "#7dfff8", fontSize: 11, fontFamily: "Menlo" },
  hide: { paddingHorizontal: 12, height: 44, justifyContent: "center" },
  web: { flex: 1, backgroundColor: "#fff" },
});
