/**
 * Settings → Browser. Home page, search engine, the bookmarks bar, Google profiles
 * (who's signed in, the agent's default, sign in / add / clear / remove) and the
 * agent's own bookmarks. Browser preferences live in the desktop app (like
 * Chrome's); the agent's bookmarks live in the backend.
 */

import { useCallback, useEffect, useState } from "react";
import { agentAddressName } from "../../lib/agent-soul";

type Profile = { id: string; label: string; google: { name: string; email: string; photo: string | null } | null; isDefault: boolean };
type View = { settings: { home: string; search: string; bookmarksBar: boolean }; engines: string[]; profiles: Profile[] };
type Bookmark = { url: string; title: string; host: string; uses: number };

type Bridge = {
  getSettings: () => Promise<View>;
  setSettings: (patch: Partial<View["settings"]>) => Promise<View>;
  profile: (op: string, args?: Record<string, string>) => Promise<View>;
};
const bridge = (): Bridge | undefined => (window as any).mekkanaDesktop?.browser?.getSettings ? (window as any).mekkanaDesktop.browser : undefined;

export const browserSettingsAvailable = () => !!bridge();

const ENGINE_LABEL: Record<string, string> = { google: "Google", bing: "Bing", duckduckgo: "DuckDuckGo" };

export function BrowserSettings() {
  const [view, setView] = useState<View | null>(null);
  const [home, setHome] = useState("");
  const [saved, setSaved] = useState(false);
  const [newProfile, setNewProfile] = useState("");
  const [marks, setMarks] = useState<Bookmark[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null); // "clear:<id>" | "remove:<id>" | "marks"
  const name = agentAddressName();

  const loadMarks = useCallback(() => {
    fetch("/browser/bookmarks")
      .then((r) => r.json())
      .then((d) => setMarks(d.bookmarks || []))
      .catch(() => setMarks([]));
  }, []);

  useEffect(() => {
    bridge()
      ?.getSettings()
      .then((v) => (setView(v), setHome(v.settings.home)));
    loadMarks();
  }, [loadMarks]);

  if (!bridge()) return <p className="settings-help">Browser settings are part of the desktop app.</p>;
  if (!view) return <p className="settings-help">Loading…</p>;

  const set = (patch: Partial<View["settings"]>) => bridge()!.setSettings(patch).then(setView);
  const profile = (op: string, args?: Record<string, string>) => bridge()!.profile(op, args).then(setView);
  const homeOk = home.trim() === "" || /^https?:\/\/\S+\.\S+/i.test(home.trim());

  return (
    <>
      <div className="settings-field">
        <label htmlFor="browser-home">Home page for new tabs — leave empty for the New Tab page</label>
        <input id="browser-home" value={home} onChange={(e) => (setHome(e.target.value), setSaved(false))} placeholder="New Tab page" spellCheck={false} />
      </div>
      <button
        type="button"
        className="settings-primary"
        disabled={!homeOk || home.trim() === view.settings.home}
        onClick={() => set({ home: home.trim() }).then(() => setSaved(true))}
      >
        {saved ? "Saved" : "Save home page"}
      </button>

      <p className="settings-help">Search engine (words typed in the address bar)</p>
      <div className="settings-chip-row">
        {view.engines.map((e) => (
          <button key={e} type="button" className={`settings-chip ${view.settings.search === e ? "active" : ""}`} onClick={() => set({ search: e })}>
            {ENGINE_LABEL[e] || e}
          </button>
        ))}
      </div>

      <p className="settings-help">Bookmarks bar</p>
      <div className="settings-chip-row">
        {[true, false].map((on) => (
          <button key={String(on)} type="button" className={`settings-chip ${view.settings.bookmarksBar === on ? "active" : ""}`} onClick={() => set({ bookmarksBar: on })}>
            {on ? "Show" : "Hide"}
          </button>
        ))}
      </div>

      <p className="settings-help">Profiles — {name} browses as one of these. You sign in to Google yourself.</p>
      {view.profiles.map((p) => (
        <div key={p.id} className="settings-field" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 180 }}>
            <strong>{p.label}</strong>
            {p.isDefault && <span style={{ marginLeft: 8, opacity: 0.8 }}>★ {name}'s default</span>}
            <div style={{ opacity: 0.65, fontSize: "0.85em" }}>{p.google ? `${p.google.name ? p.google.name + " · " : ""}${p.google.email}` : "Not signed in to Google"}</div>
          </div>
          {!p.google && (
            <button type="button" className="settings-chip" onClick={() => profile("signIn", { id: p.id })}>
              Sign in
            </button>
          )}
          {!p.isDefault && (
            <button type="button" className="settings-chip" onClick={() => profile("default", { id: p.id })}>
              Make default
            </button>
          )}
          {confirm === `clear:${p.id}` ? (
            <button type="button" className="settings-chip active" onClick={() => (setConfirm(null), profile("clear", { id: p.id }))}>
              Confirm: clear cookies, cache & sign-in
            </button>
          ) : (
            <button type="button" className="settings-chip" onClick={() => setConfirm(`clear:${p.id}`)}>
              Clear data…
            </button>
          )}
          {p.id !== "default" &&
            (confirm === `remove:${p.id}` ? (
              <button type="button" className="settings-chip active" onClick={() => (setConfirm(null), profile("remove", { id: p.id }))}>
                Confirm: remove profile
              </button>
            ) : (
              <button type="button" className="settings-chip" onClick={() => setConfirm(`remove:${p.id}`)}>
                Remove…
              </button>
            ))}
        </div>
      ))}
      <div className="settings-field" style={{ display: "flex", gap: 8 }}>
        <input value={newProfile} onChange={(e) => setNewProfile(e.target.value)} placeholder="New profile name, e.g. Work" spellCheck={false} style={{ flex: 1 }} />
        <button
          type="button"
          className="settings-chip"
          disabled={!newProfile.trim()}
          onClick={() => profile("add", { label: newProfile.trim() }).then(() => setNewProfile(""))}
        >
          Add & sign in
        </button>
      </div>

      <p className="settings-help">
        {name}'s bookmarks ({marks.length}) — sites her tasks found useful
      </p>
      {marks.map((b) => (
        <div key={b.url} className="settings-field" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.title || b.host}</div>
            <div style={{ opacity: 0.6, fontSize: "0.8em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {b.url} · used {b.uses}×
            </div>
          </div>
          <button
            type="button"
            className="settings-chip"
            onClick={() =>
              fetch(`/browser/bookmarks?url=${encodeURIComponent(b.url)}`, { method: "DELETE" })
                .then((r) => r.json())
                .then((d) => setMarks(d.bookmarks || []))
            }
          >
            Remove
          </button>
        </div>
      ))}
      {marks.length > 0 &&
        (confirm === "marks" ? (
          <button
            type="button"
            className="settings-primary"
            onClick={() =>
              fetch("/browser/bookmarks", { method: "DELETE" })
                .then((r) => r.json())
                .then((d) => (setMarks(d.bookmarks || []), setConfirm(null)))
            }
          >
            Confirm: remove all {marks.length} bookmarks
          </button>
        ) : (
          <button type="button" className="settings-chip" onClick={() => setConfirm("marks")}>
            Remove all…
          </button>
        ))}
    </>
  );
}
