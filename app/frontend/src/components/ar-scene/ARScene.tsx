import React, { useRef, useEffect } from 'react';
import * as THREE from 'three';
import { ARButton } from 'three/examples/jsm/webxr/ARButton.js';
import { CSS3DRenderer, CSS3DObject } from 'three/examples/jsm/renderers/CSS3DRenderer.js';
import './ar-scene.scss';
import { useWebcam } from '../../hooks/use-webcam';
import { agentWSClient } from '../../lib/agent-ws-client';
import { sanitizeAgentHtml } from '../../lib/agent-guard';
import { agentCaptionTag } from "../../lib/agent-soul";

// Constants from ar.js
const CONFIG = {
  CONTENT_WIDTH: 512,
  CONTENT_HEIGHT: 256,
  PLANE_WIDTH: 2,
  PLANE_HEIGHT: 1,
  TITLE_BAR_HEIGHT_PX: 64,
  TITLE_BAR_HEIGHT_UNITS: 0.25,
  CLOSE_BUTTON_SIZE: 48,
  UPDATE_INTERVAL: 1000,
  RESIZE_HANDLE_RADIUS: 0.07,
  MIN_SCALE: 0.45,
  MAX_SCALE: 2.4,
  /** Depth wheel (from the corners_and_scrollbar branch): push a window nearer / farther */
  DEPTH_TRACK_WIDTH: 0.07,
  MIN_DEPTH: 1,
  MAX_DEPTH: 8,
  /** Cap spatial AR bubbles in view — oldest closes when exceeded */
  MAX_SPATIAL_PANELS: 3,
  /** Minimum center-to-center distance so panels don't overlap */
  PANEL_MIN_SEPARATION:
    Math.hypot(2 / 2, (1 + 0.25) / 2) * 2 * 1.12, // ~diagonal of panel + margin
};

/**
 * Device-agnostic AR capability probe (frontend responsibility).
 * Prefer WebXR immersive-AR when the runtime offers it; otherwise webcam passthrough.
 * No UA / phone-vs-desktop branching — only what this device can actually do.
 */
async function resolveARMode(): Promise<"webxr-ar" | "webcam"> {
  if (typeof navigator === "undefined" || !navigator.xr?.isSessionSupported) {
    return "webcam";
  }
  try {
    const immersiveAr = await navigator.xr.isSessionSupported("immersive-ar");
    return immersiveAr ? "webxr-ar" : "webcam";
  } catch {
    return "webcam";
  }
}

// ARWindow class from ar.js, converted to TypeScript
const ARWindow = class {
  id: string;
  group: THREE.Group;
  contentMesh: THREE.Mesh | null;
  titleBarMesh: THREE.Mesh | null;
  titleBarTexture: THREE.CanvasTexture | null;
  htmlElement: HTMLElement | null;
  isDraggable: boolean;
  title: string;
  /** Stable kind for dedupe — same key updates in place, no overlap stack */
  widgetKey: string | null;
  position: { x: number; y: number; z: number };
  cssObject: CSS3DObject | null = null;
  onDestroy?: () => void;
  // World-space plane this window lives on. Dragging moves along this plane.
  // Set at spawn time (camera-facing for desktop, surface-derived for XR).
  plane: THREE.Plane = new THREE.Plane();
  _lastSentAt: number = 0;
  _pendingPosition: { x: number; y: number; z: number } | null = null;
  /** Cyan corner ball — resize handle (restored) */
  resizeMesh: THREE.Mesh | null = null;
  isResizing = false;
  resizeStart: { scale: number; pointerDist: number } | null = null;
  /** Slim track on the right edge + cyan thumb showing how far away the window is */
  depthTrackMesh: THREE.Mesh | null = null;
  depthThumbMesh: THREE.Mesh | null = null;
  depthTrackHeight = 0;

  constructor(id: string, scene: THREE.Scene, options: any = {}) {
    this.id = id;
    this.group = new THREE.Group();
    this.contentMesh = null;
    this.titleBarMesh = null;
    this.titleBarTexture = null;
    this.htmlElement = null;
    this.isDraggable = true;
    this.title = options.title || "Double Tab & Drag";
    this.widgetKey =
      typeof options.widgetKey === "string" && options.widgetKey.trim()
        ? options.widgetKey.trim().toLowerCase()
        : typeof options.widget_key === "string" && options.widget_key.trim()
          ? options.widget_key.trim().toLowerCase()
          : null;
    this.position = options.position || { x: 0, y: 0, z: -3 };
    this.onDestroy = options.onDestroy;

    this.init(scene);
  }

  init(scene: THREE.Scene) {
    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.createContentPlane();
    this.createResizeHandle();
    this.createDepthTrack();
    scene.add(this.group);
  }

  private createResizeHandle() {
    const geo = new THREE.SphereGeometry(CONFIG.RESIZE_HANDLE_RADIUS, 16, 12);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x00ffea,
      transparent: true,
      opacity: 0.9,
    });
    this.resizeMesh = new THREE.Mesh(geo, mat);
    this.resizeMesh.userData = { windowId: this.id, type: "resize" };
    this.resizeMesh.position.set(
      CONFIG.PLANE_WIDTH / 2,
      -(CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS) / 2,
      0.04
    );
    this.group.add(this.resizeMesh);
  }

  private createDepthTrack() {
    const h = (CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS) * 0.7;
    this.depthTrackHeight = h;
    const track = new THREE.Mesh(
      new THREE.PlaneGeometry(CONFIG.DEPTH_TRACK_WIDTH, h),
      new THREE.MeshBasicMaterial({ color: 0x0a2a2e, transparent: true, opacity: 0.75, side: THREE.DoubleSide })
    );
    track.userData = { windowId: this.id, type: "depth" };
    track.position.set(CONFIG.PLANE_WIDTH / 2 + CONFIG.DEPTH_TRACK_WIDTH / 2 + 0.05, -CONFIG.TITLE_BAR_HEIGHT_UNITS / 2, 0.02);
    const thumb = new THREE.Mesh(
      new THREE.PlaneGeometry(CONFIG.DEPTH_TRACK_WIDTH * 0.8, h * 0.18),
      new THREE.MeshBasicMaterial({ color: 0x00ffea, transparent: true, opacity: 0.9, side: THREE.DoubleSide })
    );
    thumb.position.z = 0.005;
    thumb.userData = { windowId: this.id, type: "depth" };
    track.add(thumb);
    this.depthTrackMesh = track;
    this.depthThumbMesh = thumb;
    this.group.add(track);
  }

  /** Move along the camera→window ray to `dist` (clamped); thumb high = far */
  setDepth(camera: THREE.Camera, dist: number) {
    const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const dir = this.group.position.clone().sub(camPos);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
    dir.normalize();
    const d = Math.min(CONFIG.MAX_DEPTH, Math.max(CONFIG.MIN_DEPTH, dist));
    this.group.position.copy(camPos.add(dir.multiplyScalar(d)));
    this.position = { x: this.group.position.x, y: this.group.position.y, z: this.group.position.z };
    this.updateDepthThumb(d);
    return d;
  }

  depthFrom(camera: THREE.Camera) {
    return new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld).distanceTo(this.group.position);
  }

  updateDepthThumb(dist: number) {
    if (!this.depthThumbMesh) return;
    const t = (Math.min(CONFIG.MAX_DEPTH, Math.max(CONFIG.MIN_DEPTH, dist)) - CONFIG.MIN_DEPTH) / (CONFIG.MAX_DEPTH - CONFIG.MIN_DEPTH);
    const travel = this.depthTrackHeight * (1 - 0.18);
    this.depthThumbMesh.position.y = -travel / 2 + t * travel;
  }

  createContentPlane() {
    // Invisible plane for raycast interactions covering title + content
    const totalHeight = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
    const geometry = new THREE.PlaneGeometry(CONFIG.PLANE_WIDTH, totalHeight);
    const material = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
    });

    this.contentMesh = new THREE.Mesh(geometry, material);
    // Offset so top of plane aligns with title bar top
    this.contentMesh.position.y = -CONFIG.TITLE_BAR_HEIGHT_UNITS / 2;
    this.contentMesh.userData = { windowId: this.id, type: 'window' };
    this.group.add(this.contentMesh);
  }

  async setHTMLContent(htmlContent: string) {
    if (this.cssObject) {
      this.group.remove(this.cssObject);
      this.cssObject = null;
    }
    // Create combined container with title bar and content
    const container = document.createElement('div');
    container.style.width = `${CONFIG.CONTENT_WIDTH}px`;
    container.style.height = `${CONFIG.CONTENT_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_PX}px`;
    container.style.overflow = 'visible'; // allow content overflow
    container.style.background = '#02080c';
    // Title bar
    const titleDiv = document.createElement('div');
    titleDiv.style.height = `${CONFIG.TITLE_BAR_HEIGHT_PX}px`;
    // Jarvis-style neon header
    titleDiv.style.background = 'rgba(10, 10, 20, 0.8)';
    titleDiv.style.borderBottom = '2px solid #00FFEA';
    titleDiv.style.boxShadow = '0 0 12px #00FFEA, inset 0 -1px 4px rgba(0,255,234,0.7)';
    titleDiv.style.color = '#00FFEA';
    titleDiv.style.fontFamily = '"Space Mono", monospace';
    titleDiv.style.fontWeight = 'bold';
    titleDiv.style.fontSize = `${CONFIG.TITLE_BAR_HEIGHT_PX * 0.4}px`;
    // titleDiv.style.padding = '0 20px';
    titleDiv.style.display = 'flex';
    titleDiv.style.alignItems = 'center';
    titleDiv.style.justifyContent = 'space-between';
    titleDiv.style.borderTopLeftRadius = '8px';
    titleDiv.style.borderTopRightRadius = '8px';
    titleDiv.textContent = this.title;
    // Add close button UI
    titleDiv.style.position = 'relative';
    const closeBtn = document.createElement('span');
    closeBtn.textContent = '×';
    closeBtn.style.position = 'absolute';
    closeBtn.style.right = '8px';
    // closeBtn.style.top = '50%';
    closeBtn.style.transform = 'translateY(-50%)';
    closeBtn.style.cursor = 'pointer';
    closeBtn.style.fontSize = `${CONFIG.CLOSE_BUTTON_SIZE * 0.6}px`;
    closeBtn.style.pointerEvents = 'auto'; // explicit so parent's 'none' doesn't block it
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.destroy();
    });
    titleDiv.appendChild(closeBtn);
    container.appendChild(titleDiv);
    // Content area
    const contentDiv = document.createElement('div');
    contentDiv.style.height = `${CONFIG.CONTENT_HEIGHT}px`;
    contentDiv.style.overflow = 'auto';
    contentDiv.style.overflowX = 'auto';
    contentDiv.style.overflowY = 'auto';
    contentDiv.style.pointerEvents = 'auto'; // content is interactive; title bar falls through
    contentDiv.innerHTML = htmlContent;
    container.appendChild(contentDiv);
    // auto-scroll the content area to bottom at a slow pace
    typeof window !== 'undefined' && (() => {
      const scrollInterval = setInterval(() => {
        if (contentDiv.scrollTop + contentDiv.clientHeight >= contentDiv.scrollHeight) {
          clearInterval(scrollInterval);
        } else {
          contentDiv.scrollTop += 1;
        }
      }, 50);
    })();
    const cssObj = new CSS3DObject(container);
    // Position to align with content plane
    cssObj.position.copy(this.contentMesh!.position);
    // Scale container px to world units
    cssObj.scale.set(
      CONFIG.PLANE_WIDTH / CONFIG.CONTENT_WIDTH,
      (CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS) / (CONFIG.CONTENT_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_PX),
      1
    );
    // Nudge forward slightly so it renders on top
    cssObj.position.z += 0.001;

    this.group.add(cssObj);
    this.cssObject = cssObj;
    this.htmlElement = container;
    container.style.pointerEvents = 'none'; // title bar falls through to WebGL for drag/close raycasting
  }

  async setIframeContent(url: string) {
    // Similar to HTML content, wrap in container
    if (this.cssObject) {
      this.group.remove(this.cssObject);
      this.cssObject = null;
    }
    const container = document.createElement('div');
    container.style.width = `${CONFIG.CONTENT_WIDTH}px`;
    // container.style.height = `${CONFIG.CONTENT_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_PX}px`;
    container.style.overflow = 'visible'; // allow content overflow
    container.style.background = '#02080c';
    const titleDiv = document.createElement('div');
    // titleDiv.style.height = `${CONFIG.TITLE_BAR_HEIGHT_PX}`;
    // Jarvis-style neon header
    titleDiv.style.background = 'rgba(10, 10, 20, 0.8)';
    titleDiv.style.borderBottom = '2px solid #00FFEA';
    titleDiv.style.boxShadow = '0 0 12px #00FFEA, inset 0 -1px 4px rgba(0,255,234,0.7)';
    titleDiv.style.color = '#00FFEA';
    titleDiv.style.fontFamily = '"Space Mono", monospace';
    titleDiv.style.fontWeight = 'bold';
    titleDiv.style.fontSize = `${CONFIG.TITLE_BAR_HEIGHT_PX * 0.4}px`;
    // titleDiv.style.padding = '0 20px';
    titleDiv.style.display = 'flex';
    titleDiv.style.alignItems = 'center';
    titleDiv.style.justifyContent = 'space-between';
    titleDiv.style.borderTopLeftRadius = '8px';
    titleDiv.style.borderTopRightRadius = '8px';
    titleDiv.textContent = this.title;
    // Add close button UI
    titleDiv.style.position = 'relative';
    const closeBtn2 = document.createElement('span');
    closeBtn2.textContent = '×';
    closeBtn2.style.position = 'absolute';
    closeBtn2.style.right = '8px';
    closeBtn2.style.top = '50%';
    closeBtn2.style.transform = 'translateY(-50%)';
    closeBtn2.style.cursor = 'pointer';
    closeBtn2.style.fontSize = `${CONFIG.CLOSE_BUTTON_SIZE * 0.6}px`;
    closeBtn2.style.pointerEvents = 'auto';
    closeBtn2.addEventListener('click', (e) => {
      e.stopPropagation();
      this.destroy();
    });
    titleDiv.appendChild(closeBtn2);
    container.appendChild(titleDiv);
    const iframe = document.createElement('iframe');
    iframe.src = url;
    iframe.style.width = `${CONFIG.CONTENT_WIDTH}px`;
    iframe.style.height = `${CONFIG.CONTENT_HEIGHT}px`;
    iframe.style.border = 'none';
    const contentWrapper = document.createElement('div');
    contentWrapper.style.pointerEvents = 'auto'; // iframe needs events
    contentWrapper.appendChild(iframe);
    container.appendChild(contentWrapper);
    const cssObj = new CSS3DObject(container);
    cssObj.position.copy(this.contentMesh!.position);
    cssObj.scale.set(
      CONFIG.PLANE_WIDTH / CONFIG.CONTENT_WIDTH,
      (CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS) / (CONFIG.CONTENT_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_PX),
      1
    );
    cssObj.position.z += 0.001;

    this.group.add(cssObj);
    this.cssObject = cssObj;
    this.htmlElement = container;
    container.style.pointerEvents = 'none'; // title bar transparent to WebGL raycasting
  }

  // No-op updateContent for interactive CSS3D mode (exists for compatibility)
  updateContent(): void {
    // no screenshot update needed for CSS3D
  }

  // Handle clicks on the content plane or iframe
  handleClick(uv: THREE.Vector2) {
    if (!this.htmlElement) return;
    const x = Math.floor(uv.x * CONFIG.CONTENT_WIDTH);
    const y = Math.floor((1 - uv.y) * CONFIG.CONTENT_HEIGHT);
    if (this.htmlElement.tagName === 'IFRAME') {
      const iframe = this.htmlElement as HTMLIFrameElement;
      const element = iframe.contentWindow?.document.elementFromPoint(x, y);
      if (element) (element as HTMLElement).click();
    } else {
      const origLeft = this.htmlElement.style.left;
      const origTop = this.htmlElement.style.top;
      this.htmlElement.style.left = '0px';
      this.htmlElement.style.top = '0px';
      const element = document.elementFromPoint(x, y);
      if (element && this.htmlElement.contains(element)) {
        (element as HTMLElement).click();
      }
      this.htmlElement.style.left = origLeft;
      this.htmlElement.style.top = origTop;
    }
  }

  // Handle click on title bar for closing or dragging
  handleTitleBarClick(uv: THREE.Vector2): boolean {
    const uvX = uv.x;
    const start = (CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16) / CONFIG.CONTENT_WIDTH;
    const end = (CONFIG.CONTENT_WIDTH - 16) / CONFIG.CONTENT_WIDTH;
    if (uvX >= start && uvX <= end) {
      this.destroy();
      return true;
    }
    return false;
  }

  destroy() {
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }
    if (this.htmlElement && this.htmlElement.parentNode) {
      this.htmlElement.parentNode.removeChild(this.htmlElement);
    }
    if (this.titleBarTexture) this.titleBarTexture.dispose();
    if (this.contentMesh) {
      this.contentMesh.geometry.dispose();
      (this.contentMesh.material as THREE.Material).dispose();
    }
    if (this.titleBarMesh) {
      this.titleBarMesh.geometry.dispose();
      (this.titleBarMesh.material as THREE.Material).dispose();
    }
    if (this.cssObject) {
      this.group.remove(this.cssObject);
    }
    if (this.resizeMesh) {
      this.resizeMesh.geometry.dispose();
      (this.resizeMesh.material as THREE.Material).dispose();
      this.resizeMesh = null;
    }
    for (const m of [this.depthThumbMesh, this.depthTrackMesh]) {
      if (!m) continue;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.depthTrackMesh = this.depthThumbMesh = null;
    this.onDestroy?.();
  }
}

export type PanelLayoutMode = "ring" | "arc" | "free";

export interface PanelLayoutOptions {
  /** ring = full circle around user; arc = frontal arc (default, always visible on webcam) */
  mode?: PanelLayoutMode;
  radius?: number;
  /** Vertical offset from eye height (meters) */
  y?: number;
  /** Arc span in degrees when mode is arc (default 150) */
  arc_degrees?: number;
  /** Yaw offset of the whole layout in degrees (0 = centered on gaze) */
  yaw?: number;
}

export type JarvisViewMode = "ar" | "browser";

export interface JarvisSceneAPI {
  createHTMLWindow: (html: string, options?: Record<string, unknown>) => Promise<void>;
  clearWindows: () => number;
  /** Arrange all panels in a ring/arc with tangential (inward-facing) planes */
  layoutWindows: (options?: PanelLayoutOptions) => { count: number; mode: string; radius: number };
  /** Rotate ring/arc by delta degrees (TV remote / agent spin) */
  spinLayout: (deltaDegrees: number) => { yaw: number };
  focusPanel: (indexOrId?: number | string) => { id: string | null; index: number };
  nextPanel: () => { id: string | null; index: number };
  prevPanel: () => { id: string | null; index: number };
  openUrl: (url: string, title?: string) => Promise<{ id?: string }>;
  setViewMode: (mode: JarvisViewMode) => { mode: JarvisViewMode };
  setTextScale: (scale: number) => { scale: number };
  announce: (message: string, durationMs?: number) => void;
  shakeWindows: (intensity?: number, durationMs?: number) => void;
  pulseWindows: (times?: number) => void;
  flashScreen: (color?: string, durationMs?: number) => void;
  showToast: (message: string, durationMs?: number) => void;
  glitch: (durationMs?: number) => void;
  spawnCard: (args: {
    title?: string;
    body?: string;
    accent?: string;
  }) => Promise<void>;
  spawnSphere: (args?: {
    radius?: number;
    color?: string;
    x?: number;
    y?: number;
    z?: number;
  }) => { id: string };
  listWindows: () => string[];
  getViewMode: () => JarvisViewMode;
  setAimVisible: (visible: boolean) => { visible: boolean };
  /** Sensing: camera pose + 3D panel positions (reported to the backend) */
  getSpatial: () => SpatialSnapshot;
  /** Backend-decided placement: put a panel at a world position, facing the viewer */
  placeWindow: (id: string, position: { x: number; y: number; z: number }) => { ok: boolean };
}

export type Vec3 = { x: number; y: number; z: number };
export type SpatialSnapshot = {
  view: { pos: Vec3; fwd: Vec3; up: Vec3 } | null;
  panels: Array<{ id: string; title: string; key: string | null; pos: Vec3 }>;
};

const r3 = (v: { x: number; y: number; z: number }): Vec3 => ({
  x: Math.round(v.x * 1000) / 1000,
  y: Math.round(v.y * 1000) / 1000,
  z: Math.round(v.z * 1000) / 1000,
});

export interface ARSceneHandles {
  createHTMLWindow: (htmlContent: string, options?: any) => Promise<void>;
  setAimVisible: (visible: boolean) => void;
}

interface ARSceneProps {
  onSessionStart?: () => void;
  onSessionEnd?: () => void;
  /** ar = camera/WebXR; browser = TV/desktop spatial browser (no camera required) */
  viewMode?: JarvisViewMode;
  /** Fired when webcam passthrough stream is ready (for floating minimap) */
  onCameraStream?: (stream: MediaStream | null) => void;
  /** Show/hide the floating 3D aim ball */
  aimVisible?: boolean;
}
const ARScene = React.forwardRef<ARSceneHandles, ARSceneProps>((props, ref) => {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cssRendererRef = useRef<CSS3DRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const windowsRef = useRef<InstanceType<typeof ARWindow>[]>([]);
  const primitivesRef = useRef<THREE.Object3D[]>([]);
  const dragStateRef = useRef({
    isDragging: false,
    draggedWindow: null as InstanceType<typeof ARWindow> | null,
    dragDepth: 0,
    dragOffset: new THREE.Vector3(),
    dragPlane: new THREE.Plane(),
    initialMousePos: new THREE.Vector2(),
    currentMousePos: new THREE.Vector2(),
    isDraggingWithMouse: false,
    smoothingFactor: 0.15, // For smooth interpolation
    targetPosition: new THREE.Vector3(),
    lastFrameTime: 0,
    velocity: new THREE.Vector3(),      // track drag velocity
    lastPosition: new THREE.Vector3(),  // previous pos for velocity calculation
  });
  /** Persistent ring/arc layout — swipe spins via yaw */
  const layoutStateRef = useRef({
    mode: "arc" as PanelLayoutMode,
    radius: 2.4,
    y: undefined as number | undefined,
    arc_degrees: undefined as number | undefined,
    yaw: 0,
  });
  const ringSpinRef = useRef({
    active: false,
    lastClientX: 0,
    lastClientY: 0,
    didMove: false,
  });
  const layoutWindowsRef = useRef<(opts?: PanelLayoutOptions, flags?: { silent?: boolean }) => {
    count: number;
    mode: string;
    radius: number;
  }>(() => ({ count: 0, mode: "arc", radius: 0 }));
  const videoRef = useRef<HTMLVideoElement>(null);
  const webcam = useWebcam();
  const overlayRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const aimDotRef = useRef<THREE.Mesh | null>(null);
  const aimVisibleRef = useRef(props.aimVisible !== false);
  const resizeStateRef = useRef<{
    active: boolean;
    win: InstanceType<typeof ARWindow> | null;
    startScale: number;
    startMouse: THREE.Vector2;
  }>({ active: false, win: null, startScale: 1, startMouse: new THREE.Vector2() });
  const depthStateRef = useRef<{ active: boolean; win: InstanceType<typeof ARWindow> | null; startDist: number; startY: number }>({
    active: false,
    win: null,
    startDist: 0,
    startY: 0,
  });
  const viewModeRef = useRef<JarvisViewMode>(props.viewMode || "ar");
  const focusIndexRef = useRef(0);
  const textScaleRef = useRef(props.viewMode === "browser" ? 1.35 : 1);
  // Keep ref in sync when landing chooses AR vs Browser/TV
  useEffect(() => {
    if (props.viewMode) {
      viewModeRef.current = props.viewMode;
      if (props.viewMode === "browser") {
        textScaleRef.current = Math.max(textScaleRef.current, 1.35);
      }
    }
  }, [props.viewMode]);

  const applyAimVisibility = (visible: boolean) => {
    aimVisibleRef.current = visible;
    if (aimDotRef.current) aimDotRef.current.visible = visible;
  };

  useEffect(() => {
    if (typeof props.aimVisible === "boolean") {
      applyAimVisibility(props.aimVisible);
    }
  }, [props.aimVisible]);

  // WebXR hit-test and surface detection
  const hitTestSourceRef = useRef<any>(null);
  const xrRefSpaceRef = useRef<any>(null);
  const latestHitRef = useRef<any>(null);
  const surfaceScanTimerRef = useRef<number>(0);

  // Debug plane visualisation
  const debugGroupRef = useRef<THREE.Group | null>(null);

  // Function to create a zoom scrollbar for a window
  const setupScrollbar = (windowObj: InstanceType<typeof ARWindow>) => {
    if (!overlayRef.current || !cameraRef.current) return;
    const idx = windowsRef.current.indexOf(windowObj);
    const scrollbar = document.createElement('div');
    // Style scrollbar
    scrollbar.style.position = 'absolute';
    scrollbar.style.top = '50%';
    scrollbar.style.transform = 'translateY(-50%)';
    scrollbar.style.right = `${20 + idx * 36}px`; // gap between scrollbars
    scrollbar.style.width = '16px';
    scrollbar.style.height = '200px'; // adjust as needed
    scrollbar.style.overflowY = 'scroll';
    scrollbar.style.background = 'rgba(255,255,255,0.2)';
    scrollbar.style.pointerEvents = 'auto'; // parent overlay has none; override here
    // Add an inner spacer to enable scrolling
    const spacer = document.createElement('div');
    spacer.style.height = '400px';
    scrollbar.appendChild(spacer);
    overlayRef.current.appendChild(scrollbar);
    // Center scrollbar
    const center = scrollbar.scrollHeight / 2 - scrollbar.clientHeight / 2;
    scrollbar.scrollTop = center;
    let lastScrollTop = center;
    scrollbar.addEventListener('scroll', () => {
      const newScrollTop = scrollbar.scrollTop;
      const delta = newScrollTop - lastScrollTop;
      lastScrollTop = newScrollTop;
      const dir = new THREE.Vector3();
      cameraRef.current!.getWorldDirection(dir);
      dir.normalize();
      // Move this window along gaze direction
      windowObj.group.position.add(dir.multiplyScalar(delta * 0.02));
      // reset to center for continuous scroll
      scrollbar.scrollTop = center;
      lastScrollTop = center;
    });
  };

  const showPlaneDebug = (windowObj: InstanceType<typeof ARWindow>) => {
    if (!sceneRef.current) return;

    // Remove any existing debug group
    if (debugGroupRef.current) {
      sceneRef.current.remove(debugGroupRef.current);
      debugGroupRef.current.traverse(obj => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).geometry?.dispose();
          const mat = (obj as THREE.Mesh).material;
          if (Array.isArray(mat)) mat.forEach(m => m.dispose());
          else (mat as THREE.Material)?.dispose();
        }
      });
      debugGroupRef.current = null;
    }

    const worldPos = new THREE.Vector3();
    windowObj.group.getWorldPosition(worldPos);
    const normal = windowObj.plane.normal.clone();

    const group = new THREE.Group();
    group.position.copy(worldPos);

    // Rotate from default +Z normal to the window's plane normal
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
    group.setRotationFromQuaternion(quat);

    // Semi-transparent fill (8 × 5 world units)
    const planeGeo = new THREE.PlaneGeometry(8, 5, 8, 5);
    group.add(new THREE.Mesh(planeGeo, new THREE.MeshBasicMaterial({
      color: 0x00ffea, transparent: true, opacity: 0.04,
      side: THREE.DoubleSide, depthWrite: false,
    })));

    // Grid lines
    group.add(new THREE.Mesh(planeGeo.clone(), new THREE.MeshBasicMaterial({
      color: 0x00ffea, wireframe: true, transparent: true, opacity: 0.25,
    })));

    // Solid border rectangle
    const borderGeo = new THREE.EdgesGeometry(new THREE.PlaneGeometry(8, 5));
    group.add(new THREE.LineSegments(borderGeo, new THREE.LineBasicMaterial({
      color: 0x00ffea,
    })));

    // Normal arrow so you can see which way the plane faces
    const arrowDir = normal.clone();
    const arrow = new THREE.ArrowHelper(arrowDir, new THREE.Vector3(0, 0, 0), 0.6, 0xff00ea, 0.15, 0.08);
    group.add(arrow);

    sceneRef.current.add(group);
    debugGroupRef.current = group;

    // Fade out over 2.5 s
    const start = performance.now();
    const fade = () => {
      if (!debugGroupRef.current || debugGroupRef.current !== group) return;
      const t = (performance.now() - start) / 2500;
      if (t >= 1) {
        sceneRef.current?.remove(group);
        debugGroupRef.current = null;
        return;
      }
      const alpha = 1 - t;
      group.traverse(obj => {
        const mat = (obj as THREE.Mesh).material as THREE.Material;
        if (mat && 'opacity' in mat) (mat as any).opacity *= alpha / (alpha + 0.001) * alpha;
      });
      requestAnimationFrame(fade);
    };
    setTimeout(() => requestAnimationFrame(fade), 800);
  };

  const sendSceneState = () => {
    const windows = windowsRef.current.map(w => ({
      id: w.id,
      title: w.title,
      position: { x: w.group.position.x, y: w.group.position.y, z: w.group.position.z },
    }));
    agentWSClient.sendStateUpdate("scene_state", { windows });
  };

  const getExistingPanelCenters = (excludeId?: string) =>
    windowsRef.current
      .filter((w) => w.id !== excludeId)
      .map((w) => {
        const p = new THREE.Vector3();
        w.group.getWorldPosition(p);
        return p;
      });

  const panelCollides = (pos: THREE.Vector3, others: THREE.Vector3[], minSep = CONFIG.PANEL_MIN_SEPARATION) =>
    others.some((o) => o.distanceTo(pos) < minSep);

  /**
   * Find a free spawn/drop position that does not overlap existing panels.
   * Searches laterally on the camera-facing plane; preserves distance from camera
   * so panels never shrink from being pushed deeper.
   */
  const findNonCollidingPosition = (
    preferred: THREE.Vector3,
    camPos: THREE.Vector3,
    existing: THREE.Vector3[],
    minSep = CONFIG.PANEL_MIN_SEPARATION
  ): THREE.Vector3 => {
    if (!panelCollides(preferred, existing, minSep)) {
      return preferred.clone();
    }

    const toPanel = preferred.clone().sub(camPos);
    const dist = Math.max(toPanel.length(), 0.5);
    const forward = toPanel.lengthSq() < 1e-6 ? new THREE.Vector3(0, 0, -1) : toPanel.normalize();
    const up = new THREE.Vector3(0, 1, 0);
    let right = new THREE.Vector3().crossVectors(forward, up);
    if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
    right.normalize();
    const planeUp = new THREE.Vector3().crossVectors(right, forward).normalize();

    const keepDistance = (p: THREE.Vector3) => {
      const dir = p.clone().sub(camPos);
      if (dir.lengthSq() < 1e-8) return preferred.clone();
      return camPos.clone().add(dir.normalize().multiplyScalar(dist));
    };

    const step = minSep * 0.9;
    for (let ring = 1; ring <= 12; ring++) {
      const count = Math.max(8, ring * 8);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const candidate = keepDistance(
          preferred
            .clone()
            .addScaledVector(right, Math.cos(angle) * step * ring)
            .addScaledVector(planeUp, Math.sin(angle) * step * ring * 0.75)
        );
        if (!panelCollides(candidate, existing, minSep)) return candidate;
      }
    }

    // Last resort: same depth, stacked up
    return keepDistance(preferred.clone().addScaledVector(planeUp, step * 3));
  };

  const getActiveCamera = (): THREE.Camera | null => {
    if (rendererRef.current) {
      try {
        return rendererRef.current.xr.getCamera();
      } catch {
        return cameraRef.current;
      }
    }
    return cameraRef.current;
  };

  /** Orient a panel so its face is tangential to a ring (normal points toward center). */
  const applyPanelPose = (
    win: InstanceType<typeof ARWindow>,
    pos: THREE.Vector3,
    normal: THREE.Vector3
  ) => {
    const n = normal.clone().normalize();
    if (n.lengthSq() < 1e-6) n.set(0, 0, 1);
    win.group.position.copy(pos);
    win.plane.setFromNormalAndCoplanarPoint(n, pos);
    win.group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
  };

  /**
   * Arrange all panels in a ring/arc around the user.
   * Each panel plane is tangential to the circle (faces the center).
   * Pass { silent: true } while spinning so we don't flood the world bus.
   */
  const layoutWindows = (
    options: PanelLayoutOptions = {},
    flags: { silent?: boolean } = {}
  ) => {
    const wins = windowsRef.current;
    const cam = getActiveCamera();
    const n = wins.length;
    const prev = layoutStateRef.current;

    const mode: PanelLayoutMode =
      options.mode === "ring" || options.mode === "free" || options.mode === "arc"
        ? options.mode
        : prev.mode === "ring" || prev.mode === "free"
          ? prev.mode
          : "arc";

    if (!n || !cam) {
      layoutStateRef.current = { ...prev, mode };
      return { count: n, mode, radius: options.radius ?? prev.radius };
    }

    if (mode === "free") {
      layoutStateRef.current = { ...prev, mode: "free" };
      return { count: n, mode, radius: prev.radius };
    }

    const camPos = new THREE.Vector3();
    cam.getWorldPosition(camPos);
    const gaze = new THREE.Vector3();
    cam.getWorldDirection(gaze);
    gaze.y = 0;
    if (gaze.lengthSq() < 1e-6) gaze.set(0, 0, -1);
    gaze.normalize();

    // Preserve spin yaw unless the agent sets an explicit yaw
    const yawDeg = typeof options.yaw === "number" ? options.yaw : prev.yaw;
    const yawRad = (yawDeg * Math.PI) / 180;
    const forward = gaze.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
    // Clamp agent radius so panels never sit on the camera or fly into the HUD
    if (typeof options.radius === "number") {
      options = {
        ...options,
        radius: Math.min(3.6, Math.max(1.4, options.radius)),
      };
    }

    // Radius large enough that chord between neighbors >= panel separation,
    // but never so close/far that agent layout wrecks the HUD frame
    const minR =
      n <= 1 ? 2.2 : CONFIG.PANEL_MIN_SEPARATION / (2 * Math.sin(Math.PI / n));
    const radius = Math.min(
      3.6,
      Math.max(options.radius ?? prev.radius ?? 2.4, Math.min(minR * 1.08, 3.6))
    );
    const yOffset = typeof options.y === "number" ? options.y : prev.y;
    const y =
      typeof yOffset === "number" ? camPos.y + yOffset : camPos.y - 0.12;

    // Center of the ring = user (camera). Panels orbit around them.
    const center = new THREE.Vector3(camPos.x, y, camPos.z);

    const arcDegrees =
      options.arc_degrees ??
      prev.arc_degrees ??
      (mode === "ring" ? 360 : 150);
    const span = (Math.min(360, Math.max(40, arcDegrees)) * Math.PI) / 180;

    const gazeAngle = Math.atan2(forward.x, forward.z);
    for (let i = 0; i < n; i++) {
      let angle: number;
      if (mode === "ring" || arcDegrees >= 359) {
        // Full circle around user; i=0 straight ahead along gaze
        angle = gazeAngle + (i / n) * Math.PI * 2;
      } else {
        // Frontal arc centered on gaze (desktop-friendly)
        const t = n === 1 ? 0.5 : i / (n - 1);
        angle = gazeAngle + (t - 0.5) * span;
      }

      const pos = new THREE.Vector3(
        center.x + Math.sin(angle) * radius,
        y,
        center.z + Math.cos(angle) * radius
      );

      // Tangential plane: face toward ring center (inward)
      const normal = center.clone().sub(pos);
      normal.y = 0;
      if (normal.lengthSq() < 1e-6) normal.copy(forward).negate();
      normal.normalize();

      applyPanelPose(wins[i], pos, normal);

      if (!flags.silent) {
        agentWSClient.sendStateUpdate("window_moved", {
          window_id: wins[i].id,
          world_position: { x: pos.x, y: pos.y, z: pos.z },
          plane_normal: { x: normal.x, y: normal.y, z: normal.z },
          layout: mode,
          yaw: yawDeg,
        });
      }
    }

    layoutStateRef.current = {
      mode,
      radius,
      y: yOffset,
      arc_degrees: arcDegrees,
      yaw: yawDeg,
    };

    if (!flags.silent) sendSceneState();
    return { count: n, mode, radius };
  };
  layoutWindowsRef.current = layoutWindows;

  // Original spawn: alternate left/right in front of camera, no auto ring pack.
  // Agent can still call layout_windows(ring|arc) when a carousel is wanted.
  const createWindow = (scene: THREE.Scene, options: any = {}) => {
    // Evict oldest bubbles when at the view cap
    while (windowsRef.current.length >= CONFIG.MAX_SPATIAL_PANELS) {
      const oldest = windowsRef.current[0];
      if (!oldest) break;
      console.log(
        `[AR] panel cap ${CONFIG.MAX_SPATIAL_PANELS} — closing oldest ${oldest.id}`
      );
      oldest.destroy();
      windowsRef.current = windowsRef.current.filter((w) => w !== oldest);
    }

    const cam = getActiveCamera();
    let camPos = new THREE.Vector3(0, 0, 5);
    if (cam) cam.getWorldPosition(camPos);

    let pos: THREE.Vector3 =
      options.position || new THREE.Vector3(0, 0, -3);
    let normal: THREE.Vector3 | null = null;
    let surfaceId: string | null = null;
    const hasExplicitPos = !!options.position;
    const layoutMode: PanelLayoutMode = options.layout || "free";

    if (hasExplicitPos) {
      const p = options.position;
      pos = p instanceof THREE.Vector3 ? p.clone() : new THREE.Vector3(p.x, p.y, p.z);
      if (options.normal) {
        const n = options.normal;
        normal = n instanceof THREE.Vector3 ? n.clone() : new THREE.Vector3(n.x, n.y, n.z);
      }
    } else if (
      rendererRef.current?.xr.isPresenting &&
      latestHitRef.current &&
      xrRefSpaceRef.current &&
      options.useHitTest !== false
    ) {
      const hitPose = latestHitRef.current.getPose(xrRefSpaceRef.current);
      if (hitPose) {
        const p = hitPose.transform.position;
        pos = new THREE.Vector3(p.x, p.y + 0.05, p.z);
        surfaceId = latestHitRef.current.__surfaceId ?? null;
      }
    } else if (cam) {
      const gaze = new THREE.Vector3();
      cam.getWorldDirection(gaze);
      gaze.y = 0;
      if (gaze.lengthSq() < 1e-6) gaze.set(0, 0, -1);
      gaze.normalize();
      const idx = windowsRef.current.length;
      const step = Math.PI / 8;
      let angleOffset = 0;
      if (idx > 0) {
        const tier = Math.min(Math.ceil(idx / 2), 2);
        const sign = idx % 2 === 1 ? 1 : -1;
        angleOffset = sign * tier * step;
      }
      const dir = gaze.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), angleOffset);
      pos = camPos.clone().add(dir.multiplyScalar(2));
      pos.y = camPos.y - 0.2;
    }

    if (typeof options.yaw === "number") {
      const yawRad = (options.yaw * Math.PI) / 180;
      const gaze = new THREE.Vector3();
      if (cam) {
        cam.getWorldDirection(gaze);
        gaze.y = 0;
        gaze.normalize();
      } else gaze.set(0, 0, -1);
      const dir = gaze.applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
      pos = camPos.clone().add(dir.multiplyScalar(options.radius ?? 2));
      pos.y = typeof options.y === "number" ? camPos.y + options.y : camPos.y - 0.2;
      normal = camPos.clone().sub(pos);
      normal.y = 0;
      normal.normalize();
    }

    if (!options.skipCollisionResolve && !options.yaw) {
      pos = findNonCollidingPosition(pos, camPos, getExistingPanelCenters());
    }

    // Optional agent-requested ring/arc rearrange after this window exists
    const wantsPack = layoutMode === "ring" || layoutMode === "arc";

    const id = `window-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const win = new ARWindow(id, scene, {
      ...options,
      position: pos,
      onDestroy: () => {
        windowsRef.current = windowsRef.current.filter((w) => w.id !== id);
        agentWSClient.sendStateUpdate("window_closed", { window_id: id });
        sendSceneState();
      },
    });

    {
      const spawnPos =
        pos instanceof THREE.Vector3
          ? pos
          : new THREE.Vector3((pos as any).x, (pos as any).y, (pos as any).z);
      let nrm =
        normal ||
        (cam
          ? new THREE.Vector3().subVectors(camPos, spawnPos)
          : new THREE.Vector3(0, 0, 1));
      if (nrm.lengthSq() < 0.001) nrm.set(0, 0, 1);
      nrm.normalize();
      applyPanelPose(win, spawnPos, nrm);
    }

    windowsRef.current.push(win as InstanceType<typeof ARWindow>);

    if (wantsPack && !hasExplicitPos) {
      layoutWindows({
        mode: layoutMode,
        radius: typeof options.radius === "number" ? options.radius : undefined,
        y: typeof options.y === "number" ? options.y : undefined,
        arc_degrees:
          typeof options.arc_degrees === "number" ? options.arc_degrees : undefined,
      });
    } else {
      const spawnPos = win.group.position;
      agentWSClient.sendStateUpdate("window_anchored", {
        window_id: id,
        surface_id: surfaceId,
        world_position: { x: spawnPos.x, y: spawnPos.y, z: spawnPos.z },
      });
      layoutStateRef.current.mode = "free";
    }

    return win;
  };

  const createHTMLWindow = async (htmlContent: string, options: any = {}) => {
    if (!sceneRef.current) return;
    // Last-line guard — never trust raw agent HTML in CSS3D
    const safe = sanitizeAgentHtml(htmlContent);
    const keyRaw =
      (typeof options.widgetKey === "string" && options.widgetKey) ||
      (typeof options.widget_key === "string" && options.widget_key) ||
      (typeof options.title === "string" && options.title) ||
      "";
    const key = keyRaw.trim().toLowerCase();

    // Same kind → update in place (no repeat / overlap stack)
    if (key) {
      const existing = windowsRef.current.find(
        (w) =>
          (w.widgetKey && w.widgetKey === key) ||
          (w.title && w.title.trim().toLowerCase() === key)
      );
      if (existing) {
        if (typeof options.title === "string" && options.title.trim()) {
          existing.title = options.title.slice(0, 48);
        }
        existing.widgetKey = key;
        await existing.setHTMLContent(safe);
        sendSceneState();
        return existing;
      }
    }

    const win = createWindow(sceneRef.current, {
      ...options,
      widgetKey: key || undefined,
    });
    await win.setHTMLContent(safe);
    sendSceneState();
    return win;
  };

  const createIframeWindow = async (url: string, options = {}) => {
    if (!sceneRef.current) return;
    const win = createWindow(sceneRef.current, options);
    await win.setIframeContent(url);
    return win;
  };

  const showFirstWindowHint = () => {
    if (windowsRef.current.length === 1 && hintRef.current) {
      hintRef.current.classList.add("visible");
      setTimeout(() => hintRef.current?.classList.remove("visible"), 3000);
    }
  };

  const clearWindows = () => {
    const n = windowsRef.current.length;
    windowsRef.current.forEach((w) => w.destroy());
    windowsRef.current = [];
    layoutStateRef.current.yaw = 0;
    sendSceneState();
    return n;
  };

  const spawnSphere = (args: {
    radius?: number;
    color?: string;
    x?: number;
    y?: number;
    z?: number;
  } = {}) => {
    if (!sceneRef.current || !cameraRef.current) {
      throw new Error("Scene not ready");
    }
    const radius = typeof args.radius === "number" ? args.radius : 0.35;
    const color = args.color || "#00ffea";
    const cam = cameraRef.current;
    const forward = new THREE.Vector3();
    cam.getWorldDirection(forward);
    const pos = new THREE.Vector3(
      typeof args.x === "number" ? args.x : cam.position.x + forward.x * 2,
      typeof args.y === "number" ? args.y : cam.position.y + forward.y * 2,
      typeof args.z === "number" ? args.z : cam.position.z + forward.z * 2
    );

    // Ensure the scene can shade meshes (HTML/CSS3D path never needed lights)
    if (!sceneRef.current.userData.hasPrimitiveLights) {
      sceneRef.current.add(new THREE.AmbientLight(0xffffff, 0.55));
      const key = new THREE.DirectionalLight(0xffffff, 0.9);
      key.position.set(2, 3, 4);
      sceneRef.current.add(key);
      sceneRef.current.userData.hasPrimitiveLights = true;
    }

    const id = `sphere-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const geo = new THREE.SphereGeometry(radius, 48, 32);
    const mat = new THREE.MeshPhongMaterial({
      color: new THREE.Color(color),
      emissive: new THREE.Color(color),
      emissiveIntensity: 0.25,
      shininess: 80,
      transparent: true,
      opacity: 0.92,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(pos);
    mesh.userData = { id, kind: "sphere" };

    const wire = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 1.02, 20, 16),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color),
        wireframe: true,
        transparent: true,
        opacity: 0.35,
      })
    );
    mesh.add(wire);

    sceneRef.current.add(mesh);
    primitivesRef.current.push(mesh);

    agentWSClient.sendStateUpdate("object_spawned", {
      object_id: id,
      kind: "sphere",
      world_position: { x: pos.x, y: pos.y, z: pos.z },
      radius,
      color,
    });

    return { id };
  };

  const shakeWindows = (intensity = 0.08, durationMs = 600) => {
    const start = performance.now();
    const origins = windowsRef.current.map((w) => ({
      win: w,
      x: w.group.position.x,
      y: w.group.position.y,
      z: w.group.position.z,
    }));
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const damp = 1 - t;
      for (const o of origins) {
        o.win.group.position.set(
          o.x + (Math.random() - 0.5) * intensity * damp,
          o.y + (Math.random() - 0.5) * intensity * damp * 0.5,
          o.z + (Math.random() - 0.5) * intensity * damp * 0.25
        );
      }
      if (t < 1) requestAnimationFrame(tick);
      else {
        for (const o of origins) o.win.group.position.set(o.x, o.y, o.z);
      }
    };
    requestAnimationFrame(tick);
  };

  const pulseWindows = (times = 2) => {
    const wins = [...windowsRef.current];
    let i = 0;
    const beat = () => {
      if (i >= times * 2) {
        wins.forEach((w) => w.group.scale.setScalar(1));
        return;
      }
      const up = i % 2 === 0;
      wins.forEach((w) => w.group.scale.setScalar(up ? 1.12 : 1));
      i += 1;
      setTimeout(beat, 160);
    };
    beat();
  };

  const flashScreen = (color = "#00ffea", durationMs = 280) => {
    const el = document.getElementById("jarvis-fx-flash");
    if (!el) return;
    el.style.background = color;
    el.classList.add("active");
    setTimeout(() => el.classList.remove("active"), durationMs);
  };

  const showToast = (message: string, durationMs = 2800) => {
    const el = document.getElementById("jarvis-fx-toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("visible");
    if (viewModeRef.current === "browser") el.classList.add("tv-large");
    else el.classList.remove("tv-large");
    setTimeout(() => {
      el.classList.remove("visible");
      el.classList.remove("tv-large");
    }, durationMs);
  };

  const announce = (message: string, durationMs = 4200) => {
    showToast(message, durationMs);
    agentWSClient.sendStateUpdate("announce", { message });
  };

  const glitch = (durationMs = 700) => {
    const wrap = document.querySelector(".ar-scene-wrapper");
    if (!wrap) return;
    wrap.classList.add("jarvis-glitch");
    setTimeout(() => wrap.classList.remove("jarvis-glitch"), durationMs);
  };

  const spinLayout = (deltaDegrees: number) => {
    layoutStateRef.current.yaw += deltaDegrees;
    layoutWindowsRef.current(
      {
        mode: layoutStateRef.current.mode === "free" ? "arc" : layoutStateRef.current.mode,
        radius: layoutStateRef.current.radius,
        y: layoutStateRef.current.y,
        arc_degrees: layoutStateRef.current.arc_degrees,
        yaw: layoutStateRef.current.yaw,
      },
      { silent: false }
    );
    return { yaw: layoutStateRef.current.yaw };
  };

  const applyFocusHighlight = (index: number) => {
    const wins = windowsRef.current;
    if (!wins.length) return { id: null as string | null, index: -1 };
    const i = ((index % wins.length) + wins.length) % wins.length;
    focusIndexRef.current = i;
    const scale = textScaleRef.current;
    wins.forEach((w, idx) => {
      w.group.scale.setScalar(idx === i ? 1.08 * scale : 0.92 * scale);
    });
    const id = wins[i].id;
    agentWSClient.sendStateUpdate("panel_focused", {
      window_id: id,
      index: i,
      title: wins[i].title,
    });
    return { id, index: i };
  };

  const focusPanel = (indexOrId?: number | string) => {
    const wins = windowsRef.current;
    if (!wins.length) return { id: null as string | null, index: -1 };
    let index = focusIndexRef.current;
    if (typeof indexOrId === "number") index = indexOrId;
    else if (typeof indexOrId === "string") {
      const found = wins.findIndex((w) => w.id === indexOrId || w.title === indexOrId);
      if (found >= 0) index = found;
    }
    return applyFocusHighlight(index);
  };

  const nextPanel = () => applyFocusHighlight(focusIndexRef.current + 1);
  const prevPanel = () => applyFocusHighlight(focusIndexRef.current - 1);

  const setTextScale = (scale: number) => {
    const s = Math.min(2.2, Math.max(0.75, scale));
    textScaleRef.current = s;
    applyFocusHighlight(focusIndexRef.current);
    document.documentElement.style.setProperty("--jarvis-text-scale", String(s));
    return { scale: s };
  };

  const setViewMode = (mode: JarvisViewMode) => {
    // One camera setup for everyone — "browser" only bumps accessibility (text), never drops camera
    viewModeRef.current = mode;
    const wrap = document.querySelector(".ar-scene-wrapper");
    wrap?.classList.toggle("browser-tv", mode === "browser");
    if (mode === "browser") {
      textScaleRef.current = Math.max(textScaleRef.current, 1.35);
      if (hintRef.current) {
        hintRef.current.textContent =
          "Camera on · ← → spin layout · ↑ ↓ focus · Esc close";
        hintRef.current.classList.add("visible");
      }
    }
    agentWSClient.sendStateUpdate("view_mode", { mode, camera: true });
    return { mode };
  };

  const openUrl = async (url: string, title?: string) => {
    if (!sceneRef.current) throw new Error("Scene not ready");
    let href = url.trim();
    if (!/^https?:\/\//i.test(href)) href = `https://${href}`;
    const label = title || (() => {
      try {
        return new URL(href).hostname;
      } catch {
        return "Page";
      }
    })();
    // Friendly browser card + iframe (many sites block framing — card still helps)
    const html = `
      <html><head><style>
        html,body{margin:0;height:100%;background:#0a0a14;color:#e8fff9;
          font-family: Georgia, "Times New Roman", serif;}
        .bar{padding:14px 18px;background:#111827;border-bottom:3px solid #00ffea;
          font-size:calc(1.1rem * var(--jarvis-text-scale, 1.2));}
        .bar strong{color:#00ffea;}
        iframe{width:100%;height:calc(100% - 52px);border:0;background:#fff;}
        .fallback{padding:24px;font-size:calc(1.25rem * var(--jarvis-text-scale, 1.2));line-height:1.5;}
        a{color:#00ffea;font-size:1.1em;}
      </style></head><body>
        <div class="bar">${agentCaptionTag()} Browser · <strong>${label.replace(/</g, "&lt;")}</strong></div>
        <iframe src="${href.replace(/"/g, "")}" title="${label.replace(/"/g, "")}"></iframe>
        <div class="fallback">If the page is blank, the site blocks embedding.
          Open: <a href="${href.replace(/"/g, "")}" target="_blank" rel="noopener">${href.replace(/</g, "&lt;")}</a>
        </div>
      </body></html>`;
    const blob = new Blob([html], { type: "text/html" });
    const blobUrl = URL.createObjectURL(blob);
    const win = await createIframeWindow(blobUrl, {
      title: label,
      layout: viewModeRef.current === "browser" ? "arc" : "arc",
    });
    URL.revokeObjectURL(blobUrl);
    announce(`Opened ${label}`);
    return { id: win?.id };
  };

  const spawnCard = async (args: {
    title?: string;
    body?: string;
    accent?: string;
  }) => {
    const accent = args.accent || "#00ffea";
    const title = args.title || "Agent Card";
    const body = args.body || "Pushed from the agent backend.";
    const large = viewModeRef.current === "browser";
    const html = `
      <html><head><style>
        body{margin:0;padding:${large ? 28 : 20}px;font-family:${large ? "Georgia, serif" : "'Space Mono',monospace"};
          background:linear-gradient(145deg,#0a0a14,#1a0033);color:${accent};}
        h1{margin:0 0 10px;font-size:${large ? 1.8 : 1.2}rem;text-shadow:0 0 12px ${accent};}
        p{margin:0;opacity:.9;line-height:1.5;font-size:${large ? 1.25 : 0.85}rem;}
        .meta{margin-top:14px;font-size:${large ? 1 : 0.7}rem;color:#ff00ea;}
      </style></head><body>
        <h1>${title.replace(/</g, "&lt;")}</h1>
        <p>${body.replace(/</g, "&lt;")}</p>
        <div class="meta">${new Date().toLocaleTimeString()}</div>
      </body></html>`;
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    await createIframeWindow(url, { title });
    URL.revokeObjectURL(url);
    showFirstWindowHint();
  };

  const setAimVisible = (visible: boolean) => {
    applyAimVisibility(visible);
    return { visible };
  };

  React.useImperativeHandle(ref, () => ({
    createHTMLWindow: async (htmlContent: string, options?: any) => {
      await createHTMLWindow(htmlContent, options);
      showFirstWindowHint();
    },
    setAimVisible: (visible: boolean) => {
      applyAimVisibility(visible);
    },
  }));

  // Global scene API for ToolExecutor / agent tools
  useEffect(() => {
    const createARHTMLWindow = async (
      html: string,
      options: Record<string, unknown> = {}
    ) => {
      if (/^\s*<\s*html/i.test(html)) {
        const blob = new Blob([html], { type: "text/html" });
        const url = URL.createObjectURL(blob);
        await createIframeWindow(url, options);
        URL.revokeObjectURL(url);
      } else {
        await createHTMLWindow(html, options);
      }
      showFirstWindowHint();
    };

    const api: JarvisSceneAPI = {
      createHTMLWindow: createARHTMLWindow,
      clearWindows,
      layoutWindows,
      spinLayout,
      focusPanel,
      nextPanel,
      prevPanel,
      openUrl,
      setViewMode,
      setTextScale,
      announce,
      shakeWindows,
      pulseWindows,
      flashScreen,
      showToast,
      glitch,
      spawnCard,
      spawnSphere,
      listWindows: () => windowsRef.current.map((w) => w.id),
      getViewMode: () => viewModeRef.current,
      setAimVisible,
      getSpatial: () => {
        const cam = getActiveCamera();
        let view: SpatialSnapshot["view"] = null;
        if (cam) {
          const pos = new THREE.Vector3();
          const fwd = new THREE.Vector3();
          const q = new THREE.Quaternion();
          cam.getWorldPosition(pos);
          cam.getWorldDirection(fwd);
          cam.getWorldQuaternion(q);
          const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
          view = { pos: r3(pos), fwd: r3(fwd), up: r3(up) };
        }
        return {
          view,
          panels: windowsRef.current.map((w) => ({
            id: w.id,
            title: w.title,
            key: w.widgetKey,
            pos: r3(w.group.position),
          })),
        };
      },
      placeWindow: (id, p) => {
        const win = windowsRef.current.find((w) => w.id === id);
        if (!win) return { ok: false };
        const pos = new THREE.Vector3(p.x, p.y, p.z);
        const camPos = new THREE.Vector3(0, 0, 5);
        getActiveCamera()?.getWorldPosition(camPos);
        const normal = camPos.clone().sub(pos);
        normal.y = 0;
        if (normal.lengthSq() < 1e-6) normal.set(0, 0, 1);
        applyPanelPose(win, pos, normal);
        layoutStateRef.current.mode = "free";
        agentWSClient.sendStateUpdate("window_moved", {
          window_id: id,
          world_position: r3(pos),
          layout: "free",
        });
        return { ok: true };
      },
    };

    (window as any).createARHTMLWindow = createARHTMLWindow;
    (window as any).jarvisScene = api;
    return () => {
      delete (window as any).createARHTMLWindow;
      delete (window as any).jarvisScene;
    };
  }, []);

  // Interaction handling
  const handleInteraction = (intersection: THREE.Intersection, isPress: boolean) => {
    const { object, uv } = intersection;
    const { windowId, type } = object.userData as { windowId: string; type: string };
    const windowObj = windowsRef.current.find(w => w.id === windowId);
    if (!windowObj) return;
    if (type === 'titlebar') {
      if (!isPress) {
        const wasClosed = windowObj.handleTitleBarClick(uv!);
        if (!wasClosed && windowObj.isDraggable) {
          startDrag(windowObj as InstanceType<typeof ARWindow>);
        }
      }
    } else if (type === 'content' && !isPress) {
      windowObj.handleClick(uv!);
    }
  };

  const startDrag = (windowObj: InstanceType<typeof ARWindow>, isMouseDrag = false, currentMouse?: THREE.Vector2) => {
    const dragState = dragStateRef.current;
    dragState.isDragging = true;
    dragState.draggedWindow = windowObj;
    windowObj.group.scale.setScalar(1.05);

    if (isMouseDrag && currentMouse && cameraRef.current) {
      dragState.isDraggingWithMouse = true;
      const worldPos = new THREE.Vector3();
      windowObj.group.getWorldPosition(worldPos);
      // Plane perpendicular to the camera's view axis passing through the window.
      // Using the view direction (not camera→window) keeps the window at constant
      // depth during drag, so perspective scale never changes while moving laterally.
      const viewNormal = new THREE.Vector3();
      cameraRef.current.getWorldDirection(viewNormal).negate();
      dragState.dragPlane.setFromNormalAndCoplanarPoint(viewNormal, worldPos);
      // Compute offset: ray hit on plane → window centre delta
      const ray = new THREE.Raycaster();
      ray.setFromCamera(currentMouse, cameraRef.current);
      const hit = new THREE.Vector3();
      if (ray.ray.intersectPlane(dragState.dragPlane, hit)) {
        dragState.dragOffset.subVectors(worldPos, hit);
      } else {
        dragState.dragOffset.set(0, 0, 0);
      }
      return;
    }

    // XR controller dragging
    if (!rendererRef.current || !rendererRef.current.xr.isPresenting) return;
    dragState.isDraggingWithMouse = false;
    const controller = rendererRef.current.xr.getController(0);
    const xrCamera = rendererRef.current.xr.getCamera();
    const objectWorldPosition = new THREE.Vector3();
    windowObj.group.getWorldPosition(objectWorldPosition);
    const camPos = new THREE.Vector3();
    xrCamera.getWorldPosition(camPos);
    // Lock drag depth to current distance so panels don't shrink while moving
    dragState.dragDepth = Math.max(objectWorldPosition.distanceTo(camPos), 0.5);
    const camDir = xrCamera.getWorldDirection(new THREE.Vector3());
    dragState.dragPlane.setFromNormalAndCoplanarPoint(camDir.clone().negate(), objectWorldPosition);
    const raycaster = new THREE.Raycaster();
    const origin = new THREE.Vector3().setFromMatrixPosition(controller.matrixWorld);
    const direction = new THREE.Vector3(0, 0, -1).applyMatrix4(new THREE.Matrix4().extractRotation(controller.matrixWorld));
    raycaster.set(origin, direction);
    const initialHit = new THREE.Vector3();
    raycaster.ray.intersectPlane(dragState.dragPlane, initialHit);
    dragState.dragOffset.subVectors(objectWorldPosition, initialHit);
  };

  const updateDrag = () => {
    const dragState = dragStateRef.current;
    if (!dragState.isDragging || !dragState.draggedWindow || !rendererRef.current) return;
    if (dragState.isDraggingWithMouse) return; // mouse drag handled in handleMouseMove

    // XR controller dragging — keep fixed depth from startDrag
    const controller = rendererRef.current.xr.getController(0);
    const xrCamera = rendererRef.current.xr.getCamera();
    const camPos = new THREE.Vector3();
    xrCamera.getWorldPosition(camPos);
    const viewDir = xrCamera.getWorldDirection(new THREE.Vector3());
    dragState.dragPlane.setFromNormalAndCoplanarPoint(
      viewDir.clone().negate(),
      camPos.clone().add(viewDir.multiplyScalar(dragState.dragDepth || 2))
    );
    const origin = new THREE.Vector3().setFromMatrixPosition(controller.matrixWorld);
    const direction = new THREE.Vector3(0, 0, -1).applyMatrix4(new THREE.Matrix4().extractRotation(controller.matrixWorld));
    const raycaster = new THREE.Raycaster();
    raycaster.set(origin, direction);
    const hit = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(dragState.dragPlane, hit)) {
      dragState.draggedWindow.group.position.copy(hit.add(dragState.dragOffset));
    }
  };

  const endDrag = () => {
    const dragState = dragStateRef.current;
    const windowObj = dragState.draggedWindow;

    dragState.isDragging = false;
    dragState.isDraggingWithMouse = false;
    dragState.draggedWindow = null;

    if (windowObj) {
      windowObj.group.scale.setScalar(1.0);
      // Update plane position to match where the window landed
      let newPos = new THREE.Vector3();
      windowObj.group.getWorldPosition(newPos);

      // If dropped on top of another panel, nudge to a free spot
      const camPos = new THREE.Vector3();
      if (cameraRef.current) cameraRef.current.getWorldPosition(camPos);
      else camPos.copy(newPos).add(new THREE.Vector3(0, 0, 2));
      const resolved = findNonCollidingPosition(
        newPos,
        camPos,
        getExistingPanelCenters(windowObj.id)
      );
      if (!resolved.equals(newPos)) {
        windowObj.group.position.copy(resolved);
        newPos = resolved;
      }

      windowObj.plane.setFromNormalAndCoplanarPoint(windowObj.plane.normal, newPos);
      // Flush any buffered drag position then send final persist event
      windowObj._pendingPosition = null;
      windowObj._lastSentAt = 0;
      agentWSClient.sendStateUpdate("window_moved", {
        window_id: windowObj.id,
        world_position: { x: newPos.x, y: newPos.y, z: newPos.z },
        plane_normal: { x: windowObj.plane.normal.x, y: windowObj.plane.normal.y, z: windowObj.plane.normal.z },
      });
      showPlaneDebug(windowObj);
    }
  };

  useEffect(() => {
    // Three.js setup
    if (typeof window === "undefined" || !mountRef.current) return;

    const currentMount = mountRef.current;
    const scene = new THREE.Scene();
    sceneRef.current = scene;
    const camera = new THREE.PerspectiveCamera(
      75,
      window.innerWidth / window.innerHeight,
      0.1,
      1000
    );
    cameraRef.current = camera;
    camera.position.z = 5;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
    });
    renderer.setClearColor(0x000000, 0); // fully transparent — camera shows through
    renderer.xr.enabled = true;
    rendererRef.current = renderer;
    currentMount.appendChild(renderer.domElement);
    // CSS3D renderer for interactive HTML
    const cssRenderer = new CSS3DRenderer();
    cssRenderer.domElement.style.position = 'absolute';
    cssRenderer.domElement.style.top = '0';
    cssRenderer.domElement.style.left = '0';
    cssRenderer.domElement.style.width = '100%';
    cssRenderer.domElement.style.height = '100%';
    cssRenderer.domElement.style.pointerEvents = 'none'; // pass through to WebGL canvas; re-enabled per-window
    cssRenderer.domElement.style.overflow = 'hidden';
    cssRenderer.domElement.style.zIndex = '2';
    cssRenderer.domElement.style.background = 'transparent';
    // Attach CSS3DRenderer on top of WebGL canvas
    currentMount.appendChild(cssRenderer.domElement);
    cssRendererRef.current = cssRenderer;
    const fitRenderers = () => {
      const w = currentMount.clientWidth || window.innerWidth;
      const h = currentMount.clientHeight || window.innerHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
      cssRenderer.setSize(w, h);
    };
    fitRenderers();
    // Mount bounds — agent panels must not resize against window scroll chrome
    window.addEventListener('resize', fitRenderers);

    // Capability-driven AR: WebXR when available, else webcam. Never show "AR NOT SUPPORTED".
    let arButton: HTMLElement | null = null;

    // Vision channel (Settings → Channels): off → the camera itself is off, not
    // just ignored. Backend site settings are the source of truth.
    let visionOn = true;
    let webcamWanted = false; // this display uses the webcam (not WebXR)
    let webcamStarting = false;
    const stopWebcam = () => {
      if (videoRef.current?.srcObject) {
        (videoRef.current.srcObject as MediaStream).getTracks().forEach((t) => t.stop());
        videoRef.current.srcObject = null;
        videoRef.current.style.display = "none";
      }
      props.onCameraStream?.(null);
    };

    const startWebcamPassthrough = async () => {
      webcamWanted = true;
      if (!visionOn || webcamStarting || videoRef.current?.srcObject) return;
      if (!navigator.mediaDevices?.getUserMedia) return;
      webcamStarting = true;
      try {
        const constraints = {
          video: {
            facingMode: { ideal: "environment" as const },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        };
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (!videoRef.current || !visionOn) {
          stream.getTracks().forEach((t) => t.stop()); // switched off while starting
          return;
        }
        videoRef.current.srcObject = stream;
        videoRef.current.style.display = "block";
        props.onCameraStream?.(stream);
      } catch {
        console.warn("[ARScene] Camera unavailable, running without video background");
        props.onCameraStream?.(null);
      } finally {
        webcamStarting = false;
      }
    };
    const offVisionChannel = agentWSClient.onSite((site) => {
      const on = (site.ui.settings as Record<string, unknown> | undefined)?.vision_channel !== false;
      if (on === visionOn) return;
      visionOn = on;
      console.log(`[ARScene] vision channel ${on ? "on — camera starting" : "off — camera stopped"}`);
      if (!on) stopWebcam();
      else if (webcamWanted) void startWebcamPassthrough();
    });

    // Floating aim / gaze ball in front of the camera (restored HUD marker)
    {
      const aimGeo = new THREE.SphereGeometry(0.035, 16, 12);
      const aimMat = new THREE.MeshBasicMaterial({
        color: 0x00ffea,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      });
      const aim = new THREE.Mesh(aimGeo, aimMat);
      aim.renderOrder = 999;
      const halo = new THREE.Mesh(
        new THREE.SphereGeometry(0.055, 12, 8),
        new THREE.MeshBasicMaterial({
          color: 0x00ffea,
          transparent: true,
          opacity: 0.25,
          depthTest: false,
          wireframe: true,
        })
      );
      aim.add(halo);
      aim.visible = aimVisibleRef.current;
      scene.add(aim);
      aimDotRef.current = aim;
    }

    const setupARMode = async () => {
      // One setup for phone / desktop / TV browser — camera is always required
      const mode = await resolveARMode();
      console.log(`[ARScene] AR mode resolved: ${mode}`);

      if (mode === "webxr-ar") {
        arButton = ARButton.createButton(renderer, {
          requiredFeatures: ["local", "anchors", "dom-overlay", "hit-test"],
          optionalFeatures: ["local-floor"],
          domOverlay: { root: document.body },
        });
        arButton.id = "ar-button";
        document.body.appendChild(arButton);
        return;
      }

      await startWebcamPassthrough();
      agentWSClient.sendStateUpdate("session_start", { platform: "desktop-webcam" });
    };
    setupARMode();

    // Controller setup for interaction
    const controller = renderer.xr.getController(0);
    scene.add(controller);

    const raycaster = new THREE.Raycaster();
    let pressStartTime = 0;
    const LONG_PRESS_DURATION = 200;

    const onSelectStart = () => {
      pressStartTime = Date.now();
      if (!renderer.xr.isPresenting) return;
      // Raycast against all window planes
      const controllerMatrix = controller.matrixWorld;
      const origin = new THREE.Vector3().setFromMatrixPosition(controllerMatrix);
      const direction = new THREE.Vector3(0, 0, -1).applyMatrix4(
        new THREE.Matrix4().extractRotation(controllerMatrix)
      );
      raycaster.set(origin, direction);
      const allPlanes = windowsRef.current.map(w => w.contentMesh!).filter(Boolean) as THREE.Mesh[];
      const hits = raycaster.intersectObjects(allPlanes, false);
      if (!hits.length) return;
      const hit = hits[0];
      const windowId = hit.object.userData.windowId as string;
      const uv = hit.uv;
      if (!uv) return;
      const windowObj = windowsRef.current.find(w => w.id === windowId);
      if (!windowObj) return;
      // Start drag on any window hit
      startDrag(windowObj);
    };

    const onSelectEnd = () => {
      if (dragStateRef.current.isDragging) {
        endDrag();
        return;
      }
      const pressDuration = Date.now() - pressStartTime;
      if (pressDuration < LONG_PRESS_DURATION && renderer.xr.isPresenting) {
        // Raycast to detect short tap for close
        const controllerMatrix = controller.matrixWorld;
        const origin = new THREE.Vector3().setFromMatrixPosition(controllerMatrix);
        const direction = new THREE.Vector3(0, 0, -1).applyMatrix4(
          new THREE.Matrix4().extractRotation(controllerMatrix)
        );
        raycaster.set(origin, direction);
        const allPlanes = windowsRef.current.map(w => w.contentMesh!).filter(Boolean) as THREE.Mesh[];
        const hits = raycaster.intersectObjects(allPlanes, false);
        if (!hits.length) return;
        const hit = hits[0];
        const uv = hit.uv;
        const object = hit.object;
        if (!uv) return;
        const windowId = object.userData.windowId as string;
        const windowObj = windowsRef.current.find(w => w.id === windowId);
        if (!windowObj) return;
        const totalUnits = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
        const titleUVThreshold = CONFIG.TITLE_BAR_HEIGHT_UNITS / totalUnits;
        // If tap in close region within title bar
        if (uv.y >= 1 - titleUVThreshold) {
          const startPx = CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16;
          const endPx = CONFIG.CONTENT_WIDTH - 16;
          const uvX = uv.x;
          const startUV = startPx / CONFIG.CONTENT_WIDTH;
          const endUV = endPx / CONFIG.CONTENT_WIDTH;
          if (uvX >= startUV && uvX <= endUV) {
            windowObj.destroy();
            windowsRef.current = windowsRef.current.filter(w => w !== windowObj);
          }
        }
      }
    };

    controller.addEventListener('selectstart', onSelectStart);
    controller.addEventListener('selectend', onSelectEnd);

    // Mouse and touch interactions for non-AR mode
    const mouse = new THREE.Vector2();
    const raycasterMouse = new THREE.Raycaster();
    let isMouseDown = false;
    let mouseDownTimer: NodeJS.Timeout | null = null;
    let mouseDownPosition = new THREE.Vector2();
    let potentialDragWindow: InstanceType<typeof ARWindow> | null = null;
    const DRAG_THRESHOLD = 0.01; // Movement threshold to start dragging
    const RING_SPIN_DEG_PER_PX = 0.35;

    const isRingLayout = () => {
      const m = layoutStateRef.current.mode;
      return m === "ring" || m === "arc";
    };

    const endRingSpin = () => {
      const spin = ringSpinRef.current;
      if (!spin.active) return;
      spin.active = false;
      if (spin.didMove) {
        // Persist final ring pose to world state
        layoutWindowsRef.current(
          {
            mode: layoutStateRef.current.mode,
            radius: layoutStateRef.current.radius,
            y: layoutStateRef.current.y,
            arc_degrees: layoutStateRef.current.arc_degrees,
            yaw: layoutStateRef.current.yaw,
          },
          { silent: false }
        );
      }
      spin.didMove = false;
      renderer.domElement.style.cursor = isRingLayout() ? "grab" : "default";
    };

    const updateMousePosition = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    };

    const getIntersectedWindow = () => {
      raycasterMouse.setFromCamera(mouse, camera);
      const allPlanes = windowsRef.current.map(w => w.contentMesh!).filter(Boolean) as THREE.Mesh[];
      const hits = raycasterMouse.intersectObjects(allPlanes, false);
      if (hits.length === 0) return null;
      
      const hit = hits[0];
      const windowId = hit.object.userData.windowId as string;
      const windowObj = windowsRef.current.find(w => w.id === windowId);
      return { windowObj, hit };
    };

    const getIntersectedDepth = () => {
      raycasterMouse.setFromCamera(mouse, camera);
      const tracks = windowsRef.current.map((w) => w.depthTrackMesh).filter(Boolean) as THREE.Mesh[];
      const hits = raycasterMouse.intersectObjects(tracks, true);
      if (!hits.length) return null;
      const windowId = hits[0].object.userData.windowId as string;
      return windowsRef.current.find((w) => w.id === windowId) || null;
    };
    const sendDepthMoved = (win: InstanceType<typeof ARWindow>) => {
      const p = win.group.position;
      agentWSClient.sendStateUpdate("window_moved", {
        window_id: win.id,
        world_position: { x: p.x, y: p.y, z: p.z },
        layout: "free",
      });
    };

    const getIntersectedResize = () => {
      raycasterMouse.setFromCamera(mouse, camera);
      const handles = windowsRef.current
        .map((w) => w.resizeMesh)
        .filter(Boolean) as THREE.Mesh[];
      const hits = raycasterMouse.intersectObjects(handles, false);
      if (!hits.length) return null;
      const windowId = hits[0].object.userData.windowId as string;
      return windowsRef.current.find((w) => w.id === windowId) || null;
    };

    const handleMouseDown = (event: MouseEvent) => {
      event.preventDefault();
      if (renderer.xr.isPresenting) return; // Don't handle mouse in AR mode
      
      updateMousePosition(event.clientX, event.clientY);
      mouseDownPosition.copy(mouse);

      // Depth track — grab to push the window nearer / farther
      const depthWin = getIntersectedDepth();
      if (depthWin) {
        isMouseDown = true;
        depthStateRef.current = { active: true, win: depthWin, startDist: depthWin.depthFrom(camera), startY: mouse.y };
        renderer.domElement.style.cursor = "ns-resize";
        return;
      }

      // Cyan corner ball — start resize
      const resizeWin = getIntersectedResize();
      if (resizeWin) {
        isMouseDown = true;
        resizeStateRef.current = {
          active: true,
          win: resizeWin,
          startScale: resizeWin.group.scale.x,
          startMouse: mouse.clone(),
        };
        renderer.domElement.style.cursor = "nwse-resize";
        return;
      }

      const result = getIntersectedWindow();

      // Ring/arc: swipe anywhere (panel or empty) spins the carousel
      if (isRingLayout() && windowsRef.current.length > 0) {
        if (result?.windowObj && result.hit.uv) {
          const uv = result.hit.uv;
          const totalUnits = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
          const titleUVThreshold = CONFIG.TITLE_BAR_HEIGHT_UNITS / totalUnits;
          if (uv.y >= 1 - titleUVThreshold) {
            const startPx = CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16;
            const endPx = CONFIG.CONTENT_WIDTH - 16;
            const startUV = startPx / CONFIG.CONTENT_WIDTH;
            const endUV = endPx / CONFIG.CONTENT_WIDTH;
            if (uv.x >= startUV && uv.x <= endUV) {
              result.windowObj.destroy();
              windowsRef.current = windowsRef.current.filter((w) => w !== result.windowObj);
              layoutWindowsRef.current({
                mode: layoutStateRef.current.mode,
                radius: layoutStateRef.current.radius,
                yaw: layoutStateRef.current.yaw,
              });
              return;
            }
          }
          showPlaneDebug(result.windowObj);
        }
        isMouseDown = true;
        ringSpinRef.current = {
          active: true,
          lastClientX: event.clientX,
          lastClientY: event.clientY,
          didMove: false,
        };
        renderer.domElement.style.cursor = "grabbing";
        potentialDragWindow = null;
        return;
      }

      if (!result) return;
      
      const { windowObj, hit } = result;
      const uv = hit.uv;
      if (!uv || !windowObj) return;

      // Debug: show this window's plane on click
      showPlaneDebug(windowObj);

      isMouseDown = true;
      potentialDragWindow = null;

      // Check if clicking in title bar area for dragging
      const totalUnits = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
      const titleUVThreshold = CONFIG.TITLE_BAR_HEIGHT_UNITS / totalUnits;
      
      if (uv.y >= 1 - titleUVThreshold) {
        // Clicking in title bar area - check for close button
        const startPx = CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16;
        const endPx = CONFIG.CONTENT_WIDTH - 16;
        const uvX = uv.x;
        const startUV = startPx / CONFIG.CONTENT_WIDTH;
        const endUV = endPx / CONFIG.CONTENT_WIDTH;
        
        if (uvX >= startUV && uvX <= endUV) {
          // Close button clicked - immediate action, no dragging
          windowObj.destroy();
          windowsRef.current = windowsRef.current.filter(w => w !== windowObj);
          return;
        }
        
        // Store potential drag window - will start dragging on mouse move
        potentialDragWindow = windowObj;
      }
    };

    const handleMouseMove = (event: MouseEvent) => {
      if (renderer.xr.isPresenting) return;

      // Failsafe: mouseup was missed (e.g. released outside window) — end drag
      // Skip for synthetic touch moves (buttons===0) while ring-spinning
      if (
        event.buttons === 0 &&
        event.isTrusted &&
        dragStateRef.current.isDragging &&
        !ringSpinRef.current.active
      ) {
        endDrag();
        isMouseDown = false;
        potentialDragWindow = null;
        return;
      }

      updateMousePosition(event.clientX, event.clientY);

      // Depth via the track: drag up = farther, down = nearer
      if (depthStateRef.current.active && depthStateRef.current.win) {
        const st = depthStateRef.current;
        st.win!.setDepth(camera, st.startDist + (mouse.y - st.startY) * (CONFIG.MAX_DEPTH - CONFIG.MIN_DEPTH));
        renderer.domElement.style.cursor = "ns-resize";
        return;
      }

      // Resize via corner ball
      if (resizeStateRef.current.active && resizeStateRef.current.win) {
        const dx = mouse.x - resizeStateRef.current.startMouse.x;
        const dy = mouse.y - resizeStateRef.current.startMouse.y;
        const delta = dx - dy;
        const next = Math.min(
          CONFIG.MAX_SCALE,
          Math.max(CONFIG.MIN_SCALE, resizeStateRef.current.startScale * (1 + delta * 1.4))
        );
        resizeStateRef.current.win.group.scale.setScalar(next);
        renderer.domElement.style.cursor = "nwse-resize";
        return;
      }

      // Spin the ring/arc with horizontal swipe
      if (ringSpinRef.current.active && isMouseDown) {
        const spin = ringSpinRef.current;
        const dx = event.clientX - spin.lastClientX;
        spin.lastClientX = event.clientX;
        spin.lastClientY = event.clientY;
        if (Math.abs(dx) > 0) {
          spin.didMove = true;
          layoutStateRef.current.yaw += dx * RING_SPIN_DEG_PER_PX;
          layoutWindowsRef.current(
            {
              mode: layoutStateRef.current.mode,
              radius: layoutStateRef.current.radius,
              y: layoutStateRef.current.y,
              arc_degrees: layoutStateRef.current.arc_degrees,
              yaw: layoutStateRef.current.yaw,
            },
            { silent: true }
          );
        }
        renderer.domElement.style.cursor = "grabbing";
        return;
      }

      const dragState = dragStateRef.current;
      
      // Check if we should start dragging based on movement threshold
      if (isMouseDown && potentialDragWindow && !dragState.isDragging) {
        const movementDistance = mouse.distanceTo(mouseDownPosition);
        if (movementDistance > DRAG_THRESHOLD) {
          // Clear any existing timer and start dragging immediately
          if (mouseDownTimer) {
            clearTimeout(mouseDownTimer);
            mouseDownTimer = null;
          }
          startDrag(potentialDragWindow, true, mouse.clone());
          potentialDragWindow = null;
        }
      }
      
      if (dragState.isDragging && dragState.isDraggingWithMouse && dragState.draggedWindow) {
        // Ray-plane intersection: stay on the view-facing plane so depth (screen size) is stable.
        // Do NOT project→clamp→unproject — that drifts Z every frame and shrinks the panel.
        const ray = new THREE.Raycaster();
        ray.setFromCamera(mouse, camera);
        const hit = new THREE.Vector3();
        if (ray.ray.intersectPlane(dragState.dragPlane, hit)) {
          const newPos = hit.add(dragState.dragOffset);
          dragState.draggedWindow.group.position.copy(newPos);
          const win = dragState.draggedWindow;
          const p = win.group.position;
          win._pendingPosition = { x: p.x, y: p.y, z: p.z };
        }
      } else {
        // Change cursor on hover over windows
        if (isRingLayout() && windowsRef.current.length > 0) {
          const result = getIntersectedWindow();
          const uv = result?.hit.uv;
          if (uv) {
            const totalUnits = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
            const titleUVThreshold = CONFIG.TITLE_BAR_HEIGHT_UNITS / totalUnits;
            if (uv.y >= 1 - titleUVThreshold) {
              const startPx = CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16;
              const endPx = CONFIG.CONTENT_WIDTH - 16;
              const startUV = startPx / CONFIG.CONTENT_WIDTH;
              const endUV = endPx / CONFIG.CONTENT_WIDTH;
              if (uv.x >= startUV && uv.x <= endUV) {
                renderer.domElement.style.cursor = "pointer";
                return;
              }
            }
          }
          renderer.domElement.style.cursor = "grab";
          return;
        }
        const result = getIntersectedWindow();
        if (result) {
          const { hit } = result;
          const uv = hit.uv;
          if (uv) {
            const totalUnits = CONFIG.PLANE_HEIGHT + CONFIG.TITLE_BAR_HEIGHT_UNITS;
            const titleUVThreshold = CONFIG.TITLE_BAR_HEIGHT_UNITS / totalUnits;
            
            if (uv.y >= 1 - titleUVThreshold) {
              // In title bar area
              const startPx = CONFIG.CONTENT_WIDTH - CONFIG.CLOSE_BUTTON_SIZE - 16;
              const endPx = CONFIG.CONTENT_WIDTH - 16;
              const uvX = uv.x;
              const startUV = startPx / CONFIG.CONTENT_WIDTH;
              const endUV = endPx / CONFIG.CONTENT_WIDTH;
              
              if (uvX >= startUV && uvX <= endUV) {
                renderer.domElement.style.cursor = 'pointer'; // Close button
              } else {
                renderer.domElement.style.cursor = 'move'; // Draggable area
              }
            } else {
              renderer.domElement.style.cursor = 'default'; // Content area
            }
          }
        } else {
          renderer.domElement.style.cursor = 'default';
        }
      }
    };

    const handleMouseUp = (_event: MouseEvent) => {
      if (renderer.xr.isPresenting) return;
      
      isMouseDown = false;
      potentialDragWindow = null; // Clear potential drag window
      
      if (mouseDownTimer) {
        clearTimeout(mouseDownTimer);
        mouseDownTimer = null;
      }

      if (depthStateRef.current.active) {
        const win = depthStateRef.current.win;
        depthStateRef.current = { active: false, win: null, startDist: 0, startY: 0 };
        renderer.domElement.style.cursor = "";
        if (win) sendDepthMoved(win);
      }

      if (resizeStateRef.current.active) {
        const win = resizeStateRef.current.win;
        resizeStateRef.current = {
          active: false,
          win: null,
          startScale: 1,
          startMouse: new THREE.Vector2(),
        };
        if (win) {
          agentWSClient.sendStateUpdate("window_resized", {
            window_id: win.id,
            scale: win.group.scale.x,
          });
        }
      }

      if (ringSpinRef.current.active) {
        endRingSpin();
      }
      
      if (dragStateRef.current.isDragging) {
        endDrag();
      }
    };

    // Touch event handlers for mobile
    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      const mouseEvent = new MouseEvent('mousedown', {
        clientX: touch.clientX,
        clientY: touch.clientY
      });
      handleMouseDown(mouseEvent);
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      event.preventDefault(); // Prevent scrolling
      const touch = event.touches[0];
      const mouseEvent = new MouseEvent('mousemove', {
        clientX: touch.clientX,
        clientY: touch.clientY
      });
      handleMouseMove(mouseEvent);
    };

    const handleTouchEnd = (event: TouchEvent) => {
      const mouseEvent = new MouseEvent('mouseup', {});
      handleMouseUp(mouseEvent);
    };

    // mousedown on canvas starts interactions; move/up captured on document so
    // fast drags that leave the canvas element still track correctly.
    // Mouse wheel over the depth track = the same control (over the content it scrolls the page inside)
    let wheelSendTimer: ReturnType<typeof setTimeout> | null = null;
    const handleWheel = (event: WheelEvent) => {
      if (renderer.xr.isPresenting) return;
      updateMousePosition(event.clientX, event.clientY);
      const win = getIntersectedDepth();
      if (!win) return;
      event.preventDefault();
      win.setDepth(camera, win.depthFrom(camera) + event.deltaY * 0.004);
      if (wheelSendTimer) clearTimeout(wheelSendTimer);
      wheelSendTimer = setTimeout(() => sendDepthMoved(win), 250);
    };
    renderer.domElement.addEventListener('wheel', handleWheel, { passive: false });
    renderer.domElement.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);

    renderer.domElement.addEventListener('touchstart', handleTouchStart, { passive: false });
    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    document.addEventListener('touchend', handleTouchEnd);
    document.addEventListener('touchcancel', handleTouchEnd);

    // Keyboard / smart-TV remote: arrows spin & focus, Enter announce, Esc close
    const handleKeyDown = (event: KeyboardEvent) => {
      if (renderer.xr.isPresenting) return;
      const tag = (event.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        layoutStateRef.current.yaw -= viewModeRef.current === "browser" ? 18 : 12;
        layoutWindowsRef.current(
          { ...layoutStateRef.current, mode: layoutStateRef.current.mode === "free" ? "arc" : layoutStateRef.current.mode },
          { silent: false }
        );
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        layoutStateRef.current.yaw += viewModeRef.current === "browser" ? 18 : 12;
        layoutWindowsRef.current(
          { ...layoutStateRef.current, mode: layoutStateRef.current.mode === "free" ? "arc" : layoutStateRef.current.mode },
          { silent: false }
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        const r = applyFocusHighlight(focusIndexRef.current - 1);
        const w = windowsRef.current[r.index];
        if (w) announce(w.title || "Panel");
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const r = applyFocusHighlight(focusIndexRef.current + 1);
        const w = windowsRef.current[r.index];
        if (w) announce(w.title || "Panel");
        return;
      }
      if (event.key === "Enter") {
        const w = windowsRef.current[focusIndexRef.current];
        if (w) {
          event.preventDefault();
          announce(w.title || "Panel focused");
          applyFocusHighlight(focusIndexRef.current);
        }
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setTextScale(textScaleRef.current + 0.1);
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setTextScale(textScaleRef.current - 0.1);
        return;
      }

      // ESC closes a spatial window first; shell opens chat when none remain
      if (event.key === "Escape" && windowsRef.current.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        const focused = windowsRef.current[focusIndexRef.current] || windowsRef.current[windowsRef.current.length - 1];
        focused.destroy();
        windowsRef.current = windowsRef.current.filter((w) => w !== focused);
        if (windowsRef.current.length) applyFocusHighlight(Math.min(focusIndexRef.current, windowsRef.current.length - 1));
        return;
      }
      
      // Ctrl/Cmd + W to close all windows
      if ((event.ctrlKey || event.metaKey) && event.key === "w") {
        event.preventDefault();
        windowsRef.current.forEach((w) => w.destroy());
        windowsRef.current = [];
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    renderer.setAnimationLoop((time: number, frame: any) => {
      // depth thumbs follow the real distance (layout / drag can move windows)
      for (const w of windowsRef.current) w.updateDepthThumb(w.depthFrom(camera));
      // ── WebXR hit-test + surface detection ──────────────────────────────────
      if (frame && xrRefSpaceRef.current) {
        // Collect latest hit-test result (used by createWindow for placement)
        if (hitTestSourceRef.current) {
          const hits = hitTestSourceRef.current.getResults(frame);
          latestHitRef.current = hits.length > 0 ? hits[0] : null;
        }

        // Send planes to the backend only when their polygon actually changed.
        // XRPlane.lastChangedTime (DOMHighResTimeStamp) advances each time the
        // device expands or refines the surface — e.g. as you walk down a hallway
        // the floor polygon grows and lastChangedTime bumps.
        // surfaceScanTimerRef tracks the frame-time of our last send, so we can
        // compare: lastChangedTime > lastSendTime → polygon is newer → send it.
        const planes: Set<any> = (frame as any).detectedPlanes;
        if (planes && planes.size > 0) {
          const surfaceList: any[] = [];
          planes.forEach((plane: any) => {
            const isNew = !plane.__sId;
            if (isNew) plane.__sId = `sf-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;

            const lastChanged: number = plane.lastChangedTime ?? 0;
            // Skip if the polygon hasn't changed since we last sent this plane
            if (!isNew && lastChanged <= surfaceScanTimerRef.current) return;

            const pose = frame.getPose(plane.planeSpace, xrRefSpaceRef.current);
            if (!pose) return;
            const p = pose.transform.position;
            const polygon = Array.from<any>(plane.polygon ?? [])
              .map((pt: any) => ({ x: pt.x, y: pt.y, z: pt.z }));
            surfaceList.push({
              id: plane.__sId,
              kind: plane.orientation === 'horizontal' ? 'horizontal' : 'vertical',
              position: { x: p.x, y: p.y, z: p.z },
              normal: plane.orientation === 'horizontal'
                ? { x: 0, y: 1, z: 0 }
                : { x: pose.transform.matrix[8], y: pose.transform.matrix[9], z: pose.transform.matrix[10] },
              polygon,
              last_changed: lastChanged,
            });
          });
          if (surfaceList.length > 0) {
            surfaceScanTimerRef.current = time; // high-water mark: current frame time
            agentWSClient.sendStateUpdate("surface_scan", { surfaces: surfaceList });
          }
        }
      }
      // ────────────────────────────────────────────────────────────────────────

      updateDrag();

      // Keep the floating aim ball in front of the camera
      if (aimDotRef.current && camera && aimVisibleRef.current) {
        const camPos = new THREE.Vector3();
        const dir = new THREE.Vector3();
        camera.getWorldPosition(camPos);
        camera.getWorldDirection(dir);
        aimDotRef.current.position.copy(camPos).addScaledVector(dir, 1.35);
        const pulse = 0.9 + 0.1 * Math.sin(time * 0.006);
        aimDotRef.current.scale.setScalar(pulse);
      }

      renderer.render(scene, camera);
      cssRenderer.render(scene, camera);
    });

    return () => {
      // Clean up event listeners
      if (mouseDownTimer) clearTimeout(mouseDownTimer);
      isMouseDown = false;
      potentialDragWindow = null;
      document.removeEventListener('keydown', handleKeyDown);
      renderer.domElement.removeEventListener('wheel', handleWheel);
      renderer.domElement.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      renderer.domElement.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchmove', handleTouchMove);
      document.removeEventListener('touchend', handleTouchEnd);
      document.removeEventListener('touchcancel', handleTouchEnd);
      
      // Clean up CSS3D renderer
      if (cssRendererRef.current && mountRef.current?.contains(cssRendererRef.current.domElement)) {
        mountRef.current.removeChild(cssRendererRef.current.domElement);
      }
      if (arButton && document.body.contains(arButton)) {
        document.body.removeChild(arButton);
      }
      renderer.dispose();
      if (currentMount.contains(renderer.domElement)) {
        currentMount.removeChild(renderer.domElement);
      }
      offVisionChannel();
      // Stop webcam tracks
      if (videoRef.current?.srcObject) {
        (videoRef.current.srcObject as MediaStream).getTracks().forEach(t => t.stop());
        videoRef.current.srcObject = null;
      }
      props.onCameraStream?.(null);
      if (aimDotRef.current) {
        scene.remove(aimDotRef.current);
        aimDotRef.current.geometry.dispose();
        (aimDotRef.current.material as THREE.Material).dispose();
        aimDotRef.current = null;
      }
    };
  }, []);


  useEffect(() => {
    if (!rendererRef.current) return;
    const renderer = rendererRef.current;
    const onStart = async () => {
      props.onSessionStart?.();
      // Stop desktop webcam — XR session provides its own camera passthrough
      if (videoRef.current?.srcObject) {
        (videoRef.current.srcObject as MediaStream).getTracks().forEach(t => t.stop());
        videoRef.current.srcObject = null;
        videoRef.current.style.display = 'none';
      }
      props.onCameraStream?.(null);
      const session = renderer.xr.getSession() as any;
      const isAR = session?.environmentBlendMode === 'alpha-blend'
                || session?.environmentBlendMode === 'additive';
      agentWSClient.sendStateUpdate("session_start", { platform: isAR ? "webxr-ar" : "webxr-vr" });

      // Set up hit-test so window placement snaps to real surfaces
      if (session) {
        try {
          const viewerSpace = await session.requestReferenceSpace('viewer');
          xrRefSpaceRef.current = await session.requestReferenceSpace('local');
          hitTestSourceRef.current = await session.requestHitTestSource({ space: viewerSpace });
        } catch (e) {
          console.warn('[ARScene] Hit-test unavailable on this device:', e);
        }
      }
    };
    const onEnd = () => {
      props.onSessionEnd?.();
      agentWSClient.sendStateUpdate("session_end", {});
      hitTestSourceRef.current?.cancel();
      hitTestSourceRef.current = null;
      xrRefSpaceRef.current = null;
      latestHitRef.current = null;
    };
    renderer.xr.addEventListener('sessionstart', onStart);
    renderer.xr.addEventListener('sessionend', onEnd);
    return () => {
      renderer.xr.removeEventListener('sessionstart', onStart);
      renderer.xr.removeEventListener('sessionend', onEnd);
    };
  }, [props.onSessionStart, props.onSessionEnd]);

  return (
    <div className="ar-scene-wrapper">
      <video ref={videoRef} className="ar-video-bg" autoPlay muted playsInline />
      <div ref={mountRef} className="ar-scene-container" />
      <div ref={overlayRef} style={{ position:'absolute', top:0, left:0, width:'100%', height:'100%', pointerEvents:'none', overflow:'hidden', zIndex: 10 }} />
      
      <div 
        ref={hintRef} 
        className="ar-interaction-hint"
        style={{ 
          position: 'absolute', 
          bottom: '80px', 
          left: '50%', 
          transform: 'translateX(-50%)',
          zIndex: 50 
        }}
      >
        Drag title bar to move · × close · ← → layout spin · ESC close
      </div>

      <div id="jarvis-fx-flash" className="jarvis-fx-flash" aria-hidden />
      <div id="jarvis-fx-toast" className="jarvis-fx-toast" aria-live="polite" />
    </div>
    );
  });

export default ARScene;