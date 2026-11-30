/**
 * Mekkana on the phone — the same structure as the desktop app:
 *
 *   shell        this React Native app (like Electron's main process)
 *   HUD          a WebView with the same React HUD; talks to the shell over the
 *                in-app message bridge (src/hud.ts)
 *   task browser WebView tabs the shell drives from inside (src/TaskBrowser.tsx)
 *   brain link   the ONE connection to the brain on the home Mac (src/link.ts) —
 *                another device, so the only network hop; use its Tailscale address
 *
 * The heavy parts (LLM, memory, vision and voice models) run on the Mac.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, Platform, Pressable, SafeAreaView, StyleSheet, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import * as SecureStore from "expo-secure-store";
import { WebView, type WebViewHandle } from "./src/WebView";
import { BrainLink, type LinkStatus, type TabCall } from "./src/link";
import { HUD_BRIDGE, HUD_ORIGIN, handleHudMessage, loadHudHtml } from "./src/hud";
import { TaskBrowser, type TaskBrowserHandle } from "./src/TaskBrowser";

type Pairing = { host: string; code: string };
const KEY = "mekkana-pairing";

export default function App() {
  const [pairing, setPairing] = useState<Pairing | null | undefined>(undefined);

  useEffect(() => {
    // development only: `EXPO_PUBLIC_DEV_PAIR="host:port|code" npx expo start` pairs
    // without the dialog, for simulator testing. Never present in a release build.
    const dev = __DEV__ ? process.env.EXPO_PUBLIC_DEV_PAIR : undefined;
    if (dev && dev.includes("|")) {
      const [host, code] = dev.split("|");
      setPairing({ host, code });
      return;
    }
    SecureStore.getItemAsync(KEY)
      .then((v) => setPairing(v ? JSON.parse(v) : null))
      .catch(() => setPairing(null));
  }, []);

  // mekkana://pair?host=…&code=… (e.g. from a QR code on the Mac) — always confirmed:
  // this decides where the phone sends its camera and mic
  useEffect(() => {
    const onUrl = (url: string | null | undefined) => {
      if (!url) return;
      const m = url.match(/^mekkana:\/\/pair\?(.*)$/);
      if (!m) return;
      const q = new URLSearchParams(m[1]);
      const host = q.get("host") || "";
      const code = q.get("code") || "";
      if (!/^[\w.-]+:\d+$/.test(host) || code.length < 8) return;
      Alert.alert("Pair with this Mac?", `Mekkana on this phone will connect to ${host} and send it the camera and microphone.`, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Pair",
          onPress: async () => {
            await SecureStore.setItemAsync(KEY, JSON.stringify({ host, code }));
            setPairing({ host, code });
          },
        },
      ]);
    };
    Linking.getInitialURL().then(onUrl);
    const sub = Linking.addEventListener("url", (e) => onUrl(e.url));
    return () => sub.remove();
  }, []);

  if (pairing === undefined) return <Splash text="STARTING MEKKANA…" />;
  if (!pairing)
    return (
      <Pair
        onPaired={async (p) => {
          await SecureStore.setItemAsync(KEY, JSON.stringify(p));
          setPairing(p);
        }}
      />
    );
  return (
    <Shell
      pairing={pairing}
      onUnpair={async () => {
        await SecureStore.deleteItemAsync(KEY);
        setPairing(null);
      }}
    />
  );
}

function Shell({ pairing, onUnpair }: { pairing: Pairing; onUnpair: () => void }) {
  const [status, setStatus] = useState<LinkStatus>("connecting");
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const hud = useRef<WebViewHandle>(null);
  const browser = useRef<TaskBrowserHandle>(null);
  const hudSockets = useRef(new Map<number, number>());
  const linkRef = useRef<BrainLink | null>(null);

  // the Mac's browser subagents drive this phone's task tabs
  const onTabCall = useCallback((c: TabCall) => {
    const link = linkRef.current;
    if (!link) return;
    (browser.current?.op(c.op, c.args) ?? Promise.reject(new Error("task browser not ready")))
      .then((r) => link.tabReply(c.id, true, r))
      .catch((e: Error) => link.tabReply(c.id, false, undefined, e.message));
  }, []);

  useEffect(() => {
    const device = Platform.OS === "ios" ? "iPhone" : "Android phone";
    const link = new BrainLink(pairing.host, pairing.code, device, setStatus, onTabCall);
    linkRef.current = link;
    link.connect();
    return () => link.close();
  }, [pairing, onTabCall]);

  // once online, fetch the HUD from the Mac (JS + CSS inlined)
  useEffect(() => {
    if (status !== "online" || html || !linkRef.current) return;
    loadHudHtml(linkRef.current)
      .then((h) => (setHtml(h), setError(null)))
      .catch((e) => setError(String(e.message || e)));
  }, [status, html]);

  const reply = (m: object) => hud.current?.injectJavaScript(`window.__mekkana && window.__mekkana(${JSON.stringify(m)}); true;`);

  if (!html) {
    const msg =
      status === "refused"
        ? "The Mac refused the pairing code."
        : status === "offline"
          ? `Can't reach the Mac at ${pairing.host} — retrying…`
          : error
            ? `Couldn't load the HUD: ${error}`
            : "CONNECTING TO THE MAC…";
    return (
      <Splash text={msg} busy={status === "connecting" || (status === "online" && !error)}>
        <Pressable onPress={onUnpair} style={styles.link}>
          <Text style={styles.linkText}>Pair again</Text>
        </Pressable>
      </Splash>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <WebView
        ref={hud}
        style={styles.root}
        source={{ html, baseUrl: HUD_ORIGIN }}
        originWhitelist={["*"]}
        injectedJavaScriptBeforeContentLoaded={HUD_BRIDGE}
        onMessage={(e: { nativeEvent: { data: string } }) => handleHudMessage(e.nativeEvent.data, linkRef.current!, reply, hudSockets.current)}
        mediaCapturePermissionGrantType="grant"
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        javaScriptEnabled
        setSupportMultipleWindows={false}
      />
      <TaskBrowser ref={browser} visible={browserOpen} onShow={setBrowserOpen} />
      <SafeAreaView pointerEvents="box-none" style={styles.overlay}>
        <Pressable onPress={() => setBrowserOpen((v) => !v)} style={[styles.pill, status !== "online" && styles.pillWarn]}>
          <Text style={styles.pillText}>{status === "online" ? "● MAC" : "○ MAC"} · TASKS</Text>
        </Pressable>
      </SafeAreaView>
    </View>
  );
}

function Pair({ onPaired }: { onPaired: (p: Pairing) => void }) {
  const [host, setHost] = useState("");
  const [code, setCode] = useState("");
  const ok = /^[\w.-]+:\d+$/.test(host.trim()) && code.trim().length >= 8;
  return (
    <SafeAreaView style={[styles.root, styles.center]}>
      <StatusBar style="light" />
      <Text style={styles.title}>MEKKANA</Text>
      <Text style={styles.sub}>Pair with the Mac running Mekkana. On the Mac: menu View → Pair a phone…</Text>
      <TextInput style={styles.input} value={host} onChangeText={setHost} placeholder="Mac address, e.g. 100.71.56.15:7443" placeholderTextColor="#2e6b6e" autoCapitalize="none" autoCorrect={false} keyboardType="url" />
      <TextInput style={styles.input} value={code} onChangeText={setCode} placeholder="Pairing code" placeholderTextColor="#2e6b6e" autoCapitalize="none" autoCorrect={false} secureTextEntry />
      <Pressable disabled={!ok} onPress={() => onPaired({ host: host.trim(), code: code.trim() })} style={[styles.button, !ok && { opacity: 0.4 }]}>
        <Text style={styles.buttonText}>PAIR</Text>
      </Pressable>
    </SafeAreaView>
  );
}

function Splash({ text, busy = true, children }: { text: string; busy?: boolean; children?: React.ReactNode }) {
  return (
    <View style={[styles.root, styles.center]}>
      <StatusBar style="light" />
      {busy && <ActivityIndicator color="#00fff7" />}
      <Text style={[styles.sub, { marginTop: 16 }]}>{text}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#02080c" },
  center: { alignItems: "center", justifyContent: "center", padding: 24 },
  overlay: { position: "absolute", top: 0, right: 0, left: 0, alignItems: "flex-end" },
  pill: { margin: 10, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: "rgba(0,255,247,0.5)", backgroundColor: "rgba(2,8,12,0.8)" },
  pillWarn: { borderColor: "rgba(255,180,0,0.7)" },
  pillText: { color: "#7dfff8", fontSize: 10, letterSpacing: 1.5, fontFamily: "Menlo" },
  title: { color: "#00fff7", fontSize: 28, letterSpacing: 8, marginBottom: 12, fontFamily: "Menlo" },
  sub: { color: "#7dfff8", fontSize: 12, textAlign: "center", opacity: 0.8, marginBottom: 20, fontFamily: "Menlo" },
  input: { width: "100%", maxWidth: 420, borderWidth: 1, borderColor: "rgba(0,255,247,0.4)", color: "#e8fff9", padding: 12, marginBottom: 12, fontFamily: "Menlo" },
  button: { marginTop: 8, borderWidth: 1, borderColor: "#00fff7", paddingHorizontal: 32, paddingVertical: 12 },
  buttonText: { color: "#00fff7", letterSpacing: 4, fontFamily: "Menlo" },
  link: { marginTop: 8, padding: 8 },
  linkText: { color: "#2e9a9e", fontSize: 12, fontFamily: "Menlo" },
});
