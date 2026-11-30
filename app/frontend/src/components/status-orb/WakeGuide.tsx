/**
 * Siri / Cortana-style voice agent setup — stepped, animated onboarding.
 */

import { useEffect, useState } from "react";
import {
  VOICE_PROVIDERS,
  getVoiceProviderDef,
  hasVoiceCredentials,
  readVoiceCredentials,
  type VoiceCredentials,
  type VoiceProviderId,
} from "../../lib/voice-providers";
import {
  agentAddressName,
  agentDisplayName,
  agentWakeExample,
} from "../../lib/agent-soul";
import "./wake-guide.scss";

type Step = "welcome" | "choose" | "connect" | "ready";

const STEPS: Step[] = ["welcome", "choose", "connect", "ready"];

export type WakeGuideProps = {
  open: boolean;
  onClose: () => void;
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  onProviderChange: (id: VoiceProviderId) => void;
  onCredentialsChange: (creds: VoiceCredentials) => void;
  onWake: (pick: {
    provider: VoiceProviderId;
    credentials: VoiceCredentials;
  }) => Promise<void>;
  waking: boolean;
};

export function WakeGuide({
  open,
  onClose,
  provider,
  credentials,
  onProviderChange,
  onCredentialsChange,
  onWake,
  waking,
}: WakeGuideProps) {
  const [step, setStep] = useState<Step>("welcome");
  const [animKey, setAnimKey] = useState(0);
  const [picked, setPicked] = useState<VoiceProviderId>(provider);
  const [draft, setDraft] = useState<VoiceCredentials>(credentials);
  const [error, setError] = useState<string | null>(null);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPicked(provider);
    setDraft(credentials);
    setError(null);
    setExiting(false);
    setStep("welcome");
    setAnimKey((k) => k + 1);
  }, [open, provider, credentials]);

  if (!open) return null;

  const def = getVoiceProviderDef(picked);
  const ready = hasVoiceCredentials(picked, draft);
  const stepIndex = STEPS.indexOf(step);

  const go = (next: Step) => {
    setError(null);
    setStep(next);
    setAnimKey((k) => k + 1);
  };

  const choose = (id: VoiceProviderId) => {
    setPicked(id);
    const creds = id === provider ? credentials : readVoiceCredentials(id);
    setDraft(creds);
  };

  const finish = async () => {
    setError(null);
    if (!ready) {
      setError(`Enter your ${def.label} details to continue`);
      go("connect");
      return;
    }
    onProviderChange(picked);
    onCredentialsChange(draft);
    go("ready");
    try {
      await onWake({ provider: picked, credentials: draft });
      setExiting(true);
      window.setTimeout(() => onClose(), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t connect");
      go("connect");
    }
  };

  return (
    <div className={`wake-setup ${exiting ? "exiting" : ""}`} role="dialog" aria-label="Set up voice agent">
      <button type="button" className="wake-setup-skip" onClick={onClose}>
        Not now
      </button>

      <div className="wake-setup-progress" aria-hidden>
        {STEPS.map((s, i) => (
          <span
            key={s}
            className={`wake-setup-dot ${i === stepIndex ? "active" : ""} ${
              i < stepIndex ? "done" : ""
            }`}
          />
        ))}
      </div>

      <div key={animKey} className="wake-setup-stage">
        {step === "welcome" && (
          <section className="wake-setup-panel welcome">
            <div className="wake-setup-hero-orb" aria-hidden>
              <span className="ring r1" />
              <span className="ring r2" />
              <span className="ring r3" />
              <span className="core" />
            </div>
            <p className="wake-setup-eyebrow">Voice assistant</p>
            <h1>Hi — I’m {agentDisplayName()}.</h1>
            <p className="wake-setup-copy">
              Let’s set up your voice agent. You’ll pick a provider, connect an
              account, then talk to me in AR.
            </p>
            <button type="button" className="wake-setup-cta" onClick={() => go("choose")}>
              Continue
            </button>
          </section>
        )}

        {step === "choose" && (
          <section className="wake-setup-panel choose">
            <p className="wake-setup-eyebrow">Step 1 of 3</p>
            <h1>Who should I speak with?</h1>
            <p className="wake-setup-copy">
              Choose the brain behind your voice. You can change this later in Settings.
            </p>
            <div className="wake-setup-providers">
              {VOICE_PROVIDERS.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  className={`wake-setup-provider ${picked === p.id ? "active" : ""}`}
                  style={{ animationDelay: `${0.08 + i * 0.07}s` }}
                  onClick={() => choose(p.id)}
                >
                  <span className="wake-setup-provider-mark" data-id={p.id}>
                    {p.label.slice(0, 1)}
                  </span>
                  <span className="wake-setup-provider-text">
                    <strong>{p.label}</strong>
                    <em>{p.blurb}</em>
                  </span>
                  <span className="wake-setup-check" aria-hidden>
                    {picked === p.id ? "✓" : ""}
                  </span>
                </button>
              ))}
            </div>
            <div className="wake-setup-actions">
              <button type="button" className="wake-setup-ghost" onClick={() => go("welcome")}>
                Back
              </button>
              <button type="button" className="wake-setup-cta" onClick={() => go("connect")}>
                Next
              </button>
            </div>
          </section>
        )}

        {step === "connect" && (
          <section className="wake-setup-panel connect">
            <p className="wake-setup-eyebrow">Step 2 of 3 · {def.label}</p>
            <h1>Connect {def.label}</h1>
            <p className="wake-setup-copy">
              Loaded from{" "}
              <code>public/agents/credentials.json</code> (and the active soul). Edit that file,
              or paste below to override on this device.
            </p>
            <div className="wake-setup-fields">
              {def.fields.map((field, i) => (
                <div
                  key={field.key}
                  className="wake-setup-field"
                  style={{ animationDelay: `${0.1 + i * 0.08}s` }}
                >
                  <label htmlFor={`wake-${picked}-${field.key}`}>{field.label}</label>
                  <input
                    id={`wake-${picked}-${field.key}`}
                    type={field.secret ? "password" : "text"}
                    autoComplete="off"
                    autoFocus={i === 0}
                    value={draft[field.key] ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    placeholder={field.placeholder}
                  />
                </div>
              ))}
            </div>
            {error && <p className="wake-setup-error">{error}</p>}
            <div className="wake-setup-actions">
              <button type="button" className="wake-setup-ghost" onClick={() => go("choose")}>
                Back
              </button>
              <button
                type="button"
                className="wake-setup-cta"
                disabled={!ready}
                onClick={() => void finish()}
              >
                Enable {agentAddressName()}
              </button>
            </div>
          </section>
        )}

        {step === "ready" && (
          <section className="wake-setup-panel ready">
            <div className={`wake-setup-hero-orb ${waking || !exiting ? "listening" : "success"}`} aria-hidden>
              <span className="ring r1" />
              <span className="ring r2" />
              <span className="ring r3" />
              <span className="core" />
            </div>
            <p className="wake-setup-eyebrow">{def.label}</p>
            <h1>{exiting ? "You’re all set" : "Coming online…"}</h1>
            <p className="wake-setup-copy">
              {exiting
                ? `Standby until greeting + name — e.g. “${agentWakeExample()}”. Answer: soft ack, then listen.`
                : `Connecting to ${def.label}. Keep this window open for a moment.`}
            </p>
            {error && <p className="wake-setup-error">{error}</p>}
          </section>
        )}
      </div>
    </div>
  );
}

export default WakeGuide;
