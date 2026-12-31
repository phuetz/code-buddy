import {
  AnimationMixer, Box3, Color, DirectionalLight, Group, HemisphereLight,
  LoadingManager, LoopOnce, OrthographicCamera, Scene, Vector3, WebGLRenderer,
  SRGBColorSpace, ACESFilmicToneMapping,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer';

// A media element can have only one MediaElementAudioSourceNode in its life.
// Reuse it across 3D toggles, and keep an already playing clip audible in 2D.
const mediaSources = new WeakMap();
let sharedAudioContext;
let activeViewers = 0;

// The model is one embedded GLB. Reject any accidental external resource even
// if a future asset contains a URI (the CSP is an additional boundary).
export function localResource(url, modelUrl) {
  const resolved = new URL(url, modelUrl);
  if ((resolved.protocol === 'blob:' && resolved.origin === new URL(modelUrl).origin) || resolved.href === modelUrl) return resolved.href;
  throw new Error('Ressource 3D externe refusée');
}

export async function createViewer({ canvas, modelUrl, signal, readState, onFallback }) {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: false, powerPreference: 'low-power' });
  activeViewers++;
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  const scene = new Scene();
  const stage = new Group();
  scene.add(stage);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 20);
  camera.position.set(0, 1.4, 3);
  camera.lookAt(0, 1.4, 0);
  scene.add(new HemisphereLight(new Color('#fff0d8'), new Color('#b69b8c'), 2.1));
  const key = new DirectionalLight('#ffe0be', 2.5);
  key.position.set(-2, 3, 4);
  scene.add(key);
  const fill = new DirectionalLight('#fff2e8', 0.8);
  fill.position.set(2, 2, -2);
  scene.add(fill);
  const stats = {
    ready: false, frames: 0, fps: 0, firstFrameMs: 0, renderMs: 0,
    mouth: 0, blink: 0, breathing: 0, thinking: false, greeting: false,
    audioRms: 0, audioTime: 0, audioContextState: 'absent', triangles: 0,
    drawCalls: 0, geometries: 0, textures: 0, paused: false,
    greetingTime: 0, performanceWindows: [],
  };
  let disposed = false;
  let model;
  let mixer;
  let frame = 0;
  let previous = 0;
  let visibleTime = 0;
  let measuredVisibleMs = 0;
  let sampleTime = 0;
  let sampleFrames = 0;
  let slowWindows = 0;
  let windowSequence = 0;
  let zoom = false;
  let pointerX = 0;
  let pointerY = 0;
  let audioContext = sharedAudioContext;
  let currentAudio;
  let source;
  let analyser;
  let audioSamples;
  let action;
  let visibility = () => {};
  const start = performance.now();
  const manager = new LoadingManager();
  manager.setURLModifier(url => localResource(url, modelUrl));
  let resourceFailed = false;
  manager.onError = () => { resourceFailed = true; };

  function releaseModel(object) {
    const geometries = new Set();
    const materials = new Set();
    const textures = new Set();
    object?.traverse(o => {
      if (o.geometry) geometries.add(o.geometry);
      if (o.skeleton) o.skeleton.dispose();
      const list = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      list.forEach(m => { materials.add(m); Object.values(m).forEach(v => { if (v?.isTexture) textures.add(v); }); });
    });
    geometries.forEach(g => g.dispose());
    materials.forEach(m => m.dispose());
    textures.forEach(t => { t.source?.data?.close?.(); t.dispose(); });
  }

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    const half = zoom ? 0.34 : 0.59;
    camera.left = -half * width / height;
    camera.right = half * width / height;
    camera.top = half;
    camera.bottom = -half;
    camera.position.y = zoom ? 1.47 : 1.26;
    camera.lookAt(0, camera.position.y, 0);
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  function disconnectAudio() {
    if (source) { source.disconnect(); source.connect(audioContext.destination); }
    if (analyser) analyser.disconnect();
    source = undefined;
    analyser = undefined;
    audioSamples = undefined;
    currentAudio = undefined;
    stats.audioRms = 0;
  }
  // The context is created/resumed by a real user gesture. A suspended context
  // never receives the media source: mobile autoplay rejection must not mute TTS.
  function unlockAudio() {
    if (disposed || !globalThis.AudioContext) return;
    if (!sharedAudioContext || sharedAudioContext.state === 'closed') sharedAudioContext = new AudioContext();
    audioContext = sharedAudioContext;
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  }
  document.addEventListener('pointerdown', unlockAudio);
  document.addEventListener('keydown', unlockAudio);
  function followPointer(event) {
    pointerX = Math.max(-1, Math.min(1, (event.clientX / innerWidth - 0.5) * 2));
    pointerY = Math.max(-1, Math.min(1, (event.clientY / innerHeight - 0.5) * 2));
  }
  document.addEventListener('pointermove', followPointer, { passive: true });
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function dispose() {
    if (disposed) return;
    disposed = true;
    activeViewers--;
    cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    document.removeEventListener('pointerdown', unlockAudio);
    document.removeEventListener('keydown', unlockAudio);
    document.removeEventListener('pointermove', followPointer);
    canvas.removeEventListener('webglcontextlost', contextLost);
    signal.removeEventListener('abort', dispose);
    disconnectAudio();
    // Closing a context attached to a media element can silence that element.
    // Let the current clip finish on its direct destination before releasing it.
    const closingContext = audioContext;
    const audio = readState().playingAudio;
    if (closingContext && audio && !audio.paused && !audio.ended) {
      const close = () => { if (!activeViewers) closingContext.close().catch(() => {}); };
      audio.addEventListener('ended', close, { once: true });
      audio.addEventListener('pause', close, { once: true });
    } else if (!activeViewers) closingContext?.close().catch(() => {});
    mixer?.stopAllAction();
    if (model) { mixer?.uncacheRoot(model); releaseModel(model); }
    renderer.dispose();
    renderer.forceContextLoss();
    stats.ready = false;
  }
  function fail(message) { if (!disposed) { dispose(); onFallback(message); } }
  function contextLost(event) { event.preventDefault(); fail('Affichage 2D : la 3D a été interrompue.'); }
  canvas.addEventListener('webglcontextlost', contextLost);
  signal.addEventListener('abort', dispose, { once: true });

  try {
    const response = await fetch(modelUrl, { signal, credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('Modèle indisponible');
    const data = await response.arrayBuffer();
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const gltf = await new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).parseAsync(data, modelUrl);
    if (disposed || signal.aborted) { releaseModel(gltf.scene); throw new DOMException('Aborted', 'AbortError'); }
    model = gltf.scene;
    if (resourceFailed) throw new Error('Texture indisponible');
    stage.add(model);
    model.traverse(o => { if (o.isMesh) o.frustumCulled = false; });
    const box = new Box3().setFromObject(model);
    if (box.isEmpty() || !gltf.animations.length) throw new Error('Modèle incomplet');
    mixer = new AnimationMixer(model);
    action = mixer.clipAction(gltf.animations[0]);
    action.setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    if (!reducedMotion) action.play();
    const head = model.getObjectByName('head');
    const chest = model.getObjectByName('chest');
    const arm = model.getObjectByName('handL') || model.getObjectByName('hand.L');
    const headRest = head?.quaternion.clone();
    const chestRest = chest?.scale.clone();
    const armRest = arm?.quaternion.clone();
    const faceMeshes = [];
    model.traverse(o => { if (o.morphTargetInfluences) faceMeshes.push(o); });
    const offset = new Vector3();
    resize();

    function animate(now) {
      if (disposed) return;
      frame = requestAnimationFrame(animate);
      if (document.hidden || canvas.clientHeight === 0 || !readState().visible) {
        previous = 0; sampleTime = 0; sampleFrames = 0; stats.paused = true; return;
      }
      if (previous && now - previous < 1000 / 30 - 1) return;
      stats.paused = false;
      const elapsed = previous ? now - previous : 0;
      const delta = Math.min(elapsed / 1000, 0.1);
      previous = now;
      visibleTime += delta;
      measuredVisibleMs += elapsed;
      const state = readState();
      stats.thinking = state.streaming && state.assistant === 'companion';
      stats.greeting = !reducedMotion && visibleTime < action.getClip().duration;
      mixer.update(delta);
      stats.greetingTime = action.time;
      stats.breathing = reducedMotion ? 0 : Math.sin(visibleTime * 1.7) * 0.007;
      if (chest && chestRest) chest.scale.set(chestRest.x + stats.breathing * 0.5, chestRest.y + stats.breathing, chestRest.z + stats.breathing);
      if (head && headRest) {
        head.quaternion.copy(headRest);
        head.rotation.y += pointerX * 0.08 + (stats.thinking && !reducedMotion ? Math.sin(visibleTime * 1.9) * 0.045 : 0);
        head.rotation.x += pointerY * 0.035;
      }
      if (arm && armRest && !stats.greeting && stats.thinking && !reducedMotion) {
        arm.quaternion.copy(armRest);
        arm.rotation.z += Math.sin(visibleTime * 2.7) * 0.07;
      }
      const audio = state.playingAudio;
      if (audio !== currentAudio && audio && !audio.paused && !audio.ended && audioContext?.state === 'running') {
        disconnectAudio();
        currentAudio = audio;
        try {
          analyser = audioContext.createAnalyser(); analyser.fftSize = 256;
          audioSamples = new Float32Array(analyser.fftSize);
          const existing = mediaSources.get(audio);
          if (existing) {
            audioContext = existing.context;
            source = existing.source;
            source.disconnect();
          } else {
            source = audioContext.createMediaElementSource(audio);
            mediaSources.set(audio, { source, context: audioContext });
          }
          source.connect(analyser); analyser.connect(audioContext.destination);
        } catch { disconnectAudio(); }
      }
      let rms = 0;
      if (analyser && audioSamples && audio && !audio.paused && !audio.ended && audioContext.state === 'running') {
        analyser.getFloatTimeDomainData(audioSamples);
        for (const value of audioSamples) rms += value * value;
        rms = Math.sqrt(rms / audioSamples.length);
      }
      stats.audioRms = rms;
      stats.audioTime = audio?.currentTime || 0;
      stats.audioContextState = audioContext?.state || 'absent';
      const targetMouth = Math.min(1, Math.max(0, (rms - 0.008) * 9));
      stats.mouth += (targetMouth - stats.mouth) * (targetMouth ? 0.65 : 1);
      const phase = visibleTime % 4.7;
      stats.blink = reducedMotion ? 0 : Math.max(0, 1 - Math.abs(phase - 3.2) / 0.12);
      faceMeshes.forEach(o => {
        o.morphTargetInfluences[o.morphTargetDictionary.mouthOpen] = stats.mouth;
        o.morphTargetInfluences[o.morphTargetDictionary.blink] = stats.blink;
      });
      offset.set(0, 0, 0); // Keep the original feet/root stationary.
      stage.position.copy(offset);
      const renderStart = performance.now();
      renderer.render(scene, camera);
      stats.renderMs = performance.now() - renderStart;
      stats.frames++;
      stats.triangles = renderer.info.render.triangles;
      stats.drawCalls = renderer.info.render.calls;
      stats.geometries = renderer.info.memory.geometries;
      stats.textures = renderer.info.memory.textures;
      if (!stats.ready) { stats.ready = true; stats.firstFrameMs = performance.now() - start; }
      if (!sampleTime) sampleTime = now;
      sampleFrames++;
      if (now - sampleTime >= 4000) {
        stats.fps = (sampleFrames - 1) * 1000 / (now - sampleTime);
        // Ignore the first warm-up window. Two further slow windows cause 2D.
        if (measuredVisibleMs > 5000) slowWindows = stats.fps < 12 ? slowWindows + 1 : 0;
        // Bounded diagnostics let QA distinguish a genuinely slow device from
        // a CPU throttle setting that still renders above the fallback budget.
        stats.performanceWindows.push({
          sequence: ++windowSequence, elapsedMs: now - sampleTime,
          intervals: sampleFrames - 1, fps: stats.fps,
          eligible: measuredVisibleMs > 5000,
        });
        if (stats.performanceWindows.length > 8) stats.performanceWindows.shift();
        sampleTime = now; sampleFrames = 0;
        if (slowWindows >= 2) fail('Affichage 2D pour garder la conversation fluide.');
      }
    }
    function visibilityReset() { previous = 0; sampleTime = 0; sampleFrames = 0; }
    visibility = visibilityReset;
    document.addEventListener('visibilitychange', visibility);
    frame = requestAnimationFrame(animate);
    return { stats, dispose, zoom() { zoom = !zoom; resize(); }, unlockAudio };
  } catch (error) { dispose(); throw error; }
}
