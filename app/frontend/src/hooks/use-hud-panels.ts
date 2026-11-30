/**
 * Subscribe to HUD bus.
 * Visibility of chrome is AI-driven via HudChrome — not operator toggles.
 */

import { useEffect, useState } from "react";
import {
  getAcquisition,
  getBiometrics,
  getGauges,
  getHudChrome,
  getHudFocus,
  getHudLog,
  getPerception,
  getSensor,
  getSpeechCaption,
  getSystemReadout,
  getVisionDetections,
  onAcquisition,
  onBiometrics,
  onGauges,
  onHudChrome,
  onHudFocus,
  onHudLog,
  onPerception,
  onSensor,
  onSpeechCaption,
  onSystemReadout,
  onVisionDetections,
  type AcquisitionState,
  type BiometricsState,
  type GaugeState,
  type HudChrome,
  type HudFocus,
  type HudLogChannel,
  type HudLogEntry,
  type PerceptionState,
  type SensorState,
  type SpeechCaptionState,
  type SystemReadoutState,
  type VisionDetectionsState,
} from "../lib/hud-bus";

export function useHudChrome() {
  const [state, setState] = useState<HudChrome>(() => getHudChrome());
  useEffect(() => onHudChrome(setState), []);
  return state;
}

export function useHudChannelLog(channel: HudLogChannel, limit = 36) {
  const [entries, setEntries] = useState<HudLogEntry[]>(() =>
    getHudLog(channel).slice(-limit)
  );

  useEffect(() => {
    return onHudLog((entry) => {
      if (entry.channel !== channel) return;
      setEntries(getHudLog(channel).slice(-limit));
    });
  }, [channel, limit]);

  return entries;
}

/** @deprecated use useHudChannelLog("agent") */
export function useHudAgentLog(limit = 24) {
  return useHudChannelLog("agent", limit);
}

export function usePerceptionPanel() {
  const [state, setState] = useState<PerceptionState>(() => getPerception());
  useEffect(() => onPerception(setState), []);
  return { state };
}

export function useAcquisitionPanel() {
  const [state, setState] = useState<AcquisitionState>(() => getAcquisition());
  useEffect(() => onAcquisition(setState), []);
  return { state };
}

export function useSensorPanel() {
  const [state, setState] = useState<SensorState>(() => getSensor());
  useEffect(() => onSensor(setState), []);
  return { state };
}

export function useGaugePanel() {
  const [state, setState] = useState<GaugeState>(() => getGauges());
  useEffect(() => onGauges(setState), []);
  return { state };
}

export function useBiometricsPanel() {
  const [state, setState] = useState<BiometricsState>(() => getBiometrics());
  useEffect(() => onBiometrics(setState), []);
  return { state };
}

/** AI / vision focus point (legacy — prefer detection boxes) */
export function useHudFocus() {
  const [state, setState] = useState<HudFocus>(() => getHudFocus());
  useEffect(() => onHudFocus(setState), []);
  return state;
}

/** YOLO / face detection boxes */
export function useVisionDetections() {
  const [state, setState] = useState<VisionDetectionsState>(() =>
    getVisionDetections()
  );
  useEffect(() => onVisionDetections(setState), []);
  return state;
}

/** Code-act host CPU / memory readout */
export function useSystemReadout() {
  const [state, setState] = useState<SystemReadoutState>(() => getSystemReadout());
  useEffect(() => onSystemReadout(setState), []);
  return state;
}

/** Top subtitle — JARVIS spoken line */
export function useSpeechCaption() {
  const [state, setState] = useState<SpeechCaptionState>(() => getSpeechCaption());
  useEffect(() => onSpeechCaption(setState), []);
  return state;
}
