// content/companionPet.js
// The Study Companion — a real WebGL/Three.js rigged character (jointed
// arms/legs as Object3D groups, lit with ambient + directional lights, so
// it actually shades like a 3D object) that floats on every page, walks,
// jumps, dances, waves, stretches, tracks your cursor with its eyes, and
// speaks via a bubble. Three.js itself ships only as an ES module these
// days, and content scripts can't statically `import` extension code, so
// this file dynamically imports vendor/three.module.js (declared as a
// web_accessible_resource in manifest.json) at startup. If that import
// ever fails (very old Chrome, module loading blocked) the script just
// does nothing rather than showing a broken pet.
//
// Honest scope note: this is procedurally-built geometry (spheres,
// capsules, cones assembled into a rig), not a sculpted/rigged character
// asset from a 3D art pipeline (Blender, etc.) — that would need actual
// 3D modeling work this codebase can't produce on its own. What's here is
// the ceiling of "3D" achievable from code alone: real depth, real
// lighting, real joints, no flat CSS/emoji illusion.
//
// Same conventions as content/floatingTimer.js: rendered inside a closed
// shadow root so host-page CSS/JS can never leak in or clash with it, and
// all real state is read from chrome.storage.local — this script only
// reads/reacts, never mutates mission/settings state itself.

(async function () {
  const MISSION_STATUS = { ACTIVE: 'active', PAUSED: 'paused' };
  const CATEGORY = { DISTRACTING: 'distracting' };

  let THREE;
  try {
    THREE = await import(chrome.runtime.getURL('vendor/three.module.js'));
  } catch (err) {
    return; // No WebGL/module support in this context — fail silently.
  }

  // Per-character palette + ear-shape modifier. shared/companion.js is the
  // source of truth for *which* characters exist — this just maps the
  // same ids to a 3D look.
  const CHARACTER_SKINS = {
    cat: { body: 0xf5a94e, accent: 0xfff3e0, ear: 'triangle' },
    dog: { body: 0xc9925b, accent: 0xfff6ec, ear: 'floppy' },
    panda: { body: 0xf5f5f5, accent: 0x232323, ear: 'round' },
    fox: { body: 0xe8703a, accent: 0xffffff, ear: 'triangle' },
    owl: { body: 0x8d6e52, accent: 0xf3e3c9, ear: 'tuft' },
    rabbit: { body: 0xf3e4ea, accent: 0xf7a8c4, ear: 'long' },
    penguin: { body: 0x2b2f3a, accent: 0xffffff, ear: 'none' },
    robot: { body: 0x8fa6b8, accent: 0x4f7cff, ear: 'antenna' },
    dragon: { body: 0x4fae7a, accent: 0xdff5e8, ear: 'spike' },
    boy: { body: 0xf2c29b, accent: 0x4a3728, ear: 'hair' },
    girl: { body: 0xf2c29b, accent: 0x7a3d5c, ear: 'hair' }
  };

  const REMINDER_MESSAGES = [
    "📢 pdaiiiiiiii krloo bhaiiiiiii!",
    "⚠️ pdaiiiiiiii krloo bhaiiiiiii! Shorts band kro!",
    "Padhai kr lo bhai! 🎯",
    "Focus kro bro, time waste mat kro! ⏰",
    "Let's focus together 🌸"
  ];
  const CELEBRATE_MESSAGES = ['Mission complete! \uD83C\uDF89', 'Great focus today! \u2B50', 'Nailed it! \uD83C\uDF8A'];

  const STAGE_W = 116;
  const STAGE_H = 138;

  let host = null;
  let shadow = null;
  let els = {}; // { stage, canvas, bubble, closeBtn }
  let renderer = null;
  let scene = null;
  let camera = null;
  let rig = null; // { group, parts }
  let clock = null;
  let rafId = null;

  let currentMission = null;
  let missionHistoryLen = null;
  let companionEnabled = true;
  let characterId = 'cat';
  let sizeScale = 1;
  let lastMood = null;

  let distractedSinceTs = null;
  let reminderShownFor = null;
  let walkTimer = null;
  let stretchTimer = null;
  let dragState = null;
  let walkingAnim = false;

  // Transient one-off action (jump / dance / wave / stretch), each with a
  // start timestamp (clock.elapsedTime) and duration in seconds.
  let action = null;

  let mouseNX = 0; // normalized cursor offset relative to the pet, -1..1
  let mouseNY = 0;
  let nextBlinkAt = 2;
  let blinkUntil = 0;

  function getMood() {
    if (!currentMission) return 'sleeping';
    if (currentMission.status === MISSION_STATUS.PAUSED) return 'paused';
    if (currentMission.activeSegment && currentMission.activeSegment.category === CATEGORY.DISTRACTING) return 'distracted';
    return 'studying';
  }

  function skinFor(id) {
    return CHARACTER_SKINS[id] || CHARACTER_SKINS.cat;
  }

  // -------------------------------------------------------------------
  // Rig construction
  // -------------------------------------------------------------------

  function addEars(group, skin, bodyMat, accentMat) {
    const mk = (geom, mat, pos, rot, scale) => {
      const m = new THREE.Mesh(geom, mat);
      m.position.set(pos[0], pos[1], pos[2]);
      if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
      if (scale) m.scale.set(scale[0], scale[1], scale[2]);
      group.add(m);
      return m;
    };
    switch (skin.ear) {
      case 'triangle': {
        const g = new THREE.ConeGeometry(0.26, 0.48, 4);
        mk(g, bodyMat, [-0.55, 0.85, 0.05], [0, 0, -0.35]);
        mk(g, bodyMat, [0.55, 0.85, 0.05], [0, 0, 0.35]);
        break;
      }
      case 'floppy': {
        const g = new THREE.SphereGeometry(0.22, 12, 10);
        mk(g, bodyMat, [-0.78, 0.5, 0.05], [0, 0, -0.15], [0.65, 1.7, 0.55]);
        mk(g, bodyMat, [0.78, 0.5, 0.05], [0, 0, 0.15], [0.65, 1.7, 0.55]);
        break;
      }
      case 'round': {
        const g = new THREE.SphereGeometry(0.3, 14, 12);
        mk(g, bodyMat, [-0.7, 0.85, -0.05]);
        mk(g, bodyMat, [0.7, 0.85, -0.05]);
        break;
      }
      case 'long': {
        const g = new THREE.CapsuleGeometry(0.13, 0.5, 4, 8);
        mk(g, accentMat, [-0.35, 1.25, 0], [0, 0, -0.15]);
        mk(g, accentMat, [0.35, 1.25, 0], [0, 0, 0.15]);
        break;
      }
      case 'tuft': {
        const g = new THREE.ConeGeometry(0.11, 0.24, 4);
        mk(g, bodyMat, [-0.4, 1.0, 0.1], [0, 0, -0.3]);
        mk(g, bodyMat, [0.4, 1.0, 0.1], [0, 0, 0.3]);
        break;
      }
      case 'antenna': {
        const g = new THREE.CylinderGeometry(0.03, 0.03, 0.4, 6);
        mk(g, accentMat, [0, 1.15, 0]);
        mk(new THREE.SphereGeometry(0.08, 8, 8), accentMat, [0, 1.35, 0]);
        break;
      }
      case 'spike': {
        const g = new THREE.ConeGeometry(0.12, 0.35, 4);
        mk(g, accentMat, [-0.3, 1.0, 0]);
        mk(g, accentMat, [0.3, 1.0, 0]);
        break;
      }
      case 'hair': {
        const g = new THREE.SphereGeometry(0.75, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2);
        mk(g, accentMat, [0, 0.82, -0.05], [0, 0, 0], [1, 0.6, 1]);
        break;
      }
      default:
        break;
    }
  }

  function buildRig(skin) {
    const group = new THREE.Group();

    const bodyMat = new THREE.MeshStandardMaterial({ color: skin.body, roughness: 0.55, metalness: 0.04 });
    const legMat = new THREE.MeshStandardMaterial({ color: skin.body, roughness: 0.55, metalness: 0.04 });
    legMat.color.multiplyScalar(0.78);
    const accentMat = new THREE.MeshStandardMaterial({ color: skin.accent, roughness: 0.6 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x22252b, roughness: 0.35 });
    const whiteMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.25 });

    const body = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 18), bodyMat);
    body.scale.set(1, 1.05, 0.92);
    group.add(body);

    const belly = new THREE.Mesh(new THREE.SphereGeometry(0.62, 16, 12), accentMat);
    belly.position.set(0, -0.12, 0.8);
    belly.scale.set(1, 1.05, 0.3);
    group.add(belly);

    addEars(group, skin, bodyMat, accentMat);

    const eyeGroup = new THREE.Group();
    eyeGroup.position.set(0, 0.2, 0.84);
    // Slightly bigger, closer-set eyes read as "cuter" (classic kawaii proportion) —
    // the old 0.16-radius eyes at ±0.32 felt too far apart and too small.
    const eyeGeom = new THREE.SphereGeometry(0.185, 14, 12);
    const pupilGeom = new THREE.SphereGeometry(0.09, 10, 8);
    const shineGeom = new THREE.SphereGeometry(0.03, 8, 8);
    const eyeL = new THREE.Mesh(eyeGeom, whiteMat); eyeL.position.set(-0.27, 0, 0.05);
    const eyeR = new THREE.Mesh(eyeGeom, whiteMat); eyeR.position.set(0.27, 0, 0.05);
    const pupilL = new THREE.Mesh(pupilGeom, darkMat); pupilL.position.set(-0.27, -0.01, 0.2);
    const pupilR = new THREE.Mesh(pupilGeom, darkMat); pupilR.position.set(0.27, -0.01, 0.2);
    // A tiny bright highlight offset toward the upper-left of each pupil is what
    // makes an eye look "alive" instead of a flat dark dot — a cheap trick that
    // does a lot of the cuteness work.
    const shineMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const shineL = new THREE.Mesh(shineGeom, shineMat); shineL.position.set(-0.32, 0.05, 0.27);
    const shineR = new THREE.Mesh(shineGeom, shineMat); shineR.position.set(0.22, 0.05, 0.27);
    eyeGroup.add(eyeL, eyeR, pupilL, pupilR, shineL, shineR);
    group.add(eyeGroup);

    // Blush — two soft flattened circles on the cheeks. Always a warm
    // pink/rose regardless of the character's accent color: tying it to
    // skin.accent (as an earlier pass did) breaks badly for characters whose
    // accent is dark or a cool color — panda's accent is near-black, robot's
    // is blue — producing a black or blue "blush," which reads as a bruise
    // or a UI glitch rather than cuteness.
    const blushMat = new THREE.MeshStandardMaterial({ color: 0xff90a8, roughness: 0.9, transparent: true, opacity: 0.5 });
    const blushGeom = new THREE.CircleGeometry(0.13, 16);
    // z must clear the body sphere's actual surface at this x/y, not just look
    // "about right" — the sphere is scaled (1, 1.05, 0.92), so its surface
    // isn't a fixed z. At x=±0.5, y=-0.02 the true surface is z≈0.797; the
    // previous z=0.78 sat *inside* the mesh and would never actually render.
    const blushL = new THREE.Mesh(blushGeom, blushMat); blushL.position.set(-0.5, -0.02, 0.815); blushL.rotation.y = 0.5;
    const blushR = new THREE.Mesh(blushGeom, blushMat); blushR.position.set(0.5, -0.02, 0.815); blushR.rotation.y = -0.5;
    group.add(blushL, blushR);

    // A curved smile (half a torus ring) reads far cuter than the old solid
    // dark oval, which looked like a flat blob rather than an expression.
    // TorusGeometry's default arc=[0, π] traces the TOP half of a ring (a
    // frown-like cap); rotating that mesh 180° around Z maps every point
    // (x, y) to (-x, -y), which flips it into the BOTTOM half of the ring —
    // a symmetric, centered smile curve.
    const mouth = new THREE.Mesh(
      new THREE.TorusGeometry(0.11, 0.02, 8, 16, Math.PI),
      darkMat
    );
    mouth.position.set(0, -0.16, 0.93);
    mouth.rotation.z = Math.PI;
    group.add(mouth);

    const armGeom = new THREE.CapsuleGeometry(0.12, 0.5, 4, 8);
    const armL = new THREE.Group(); armL.position.set(-0.92, 0.2, 0);
    const armLMesh = new THREE.Mesh(armGeom, bodyMat); armLMesh.position.y = -0.28; armL.add(armLMesh);
    const armR = new THREE.Group(); armR.position.set(0.92, 0.2, 0);
    const armRMesh = new THREE.Mesh(armGeom, bodyMat); armRMesh.position.y = -0.28; armR.add(armRMesh);
    armL.rotation.z = 0.24;
    armR.rotation.z = -0.24;
    group.add(armL, armR);

    const legGeom = new THREE.CapsuleGeometry(0.14, 0.36, 4, 8);
    const legL = new THREE.Group(); legL.position.set(-0.38, -0.98, 0);
    const legLMesh = new THREE.Mesh(legGeom, legMat); legLMesh.position.y = -0.22; legL.add(legLMesh);
    const legR = new THREE.Group(); legR.position.set(0.38, -0.98, 0);
    const legRMesh = new THREE.Mesh(legGeom, legMat); legRMesh.position.y = -0.22; legR.add(legRMesh);
    group.add(legL, legR);

    const shadowMesh = new THREE.Mesh(
      new THREE.CircleGeometry(0.9, 24),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.2 })
    );
    shadowMesh.rotation.x = -Math.PI / 2;
    shadowMesh.position.y = -1.55;

    group.scale.setScalar(0.92);
    group.position.y = -0.05;

    return {
      group,
      parts: { body, eyeGroup, eyeL, eyeR, pupilL, pupilR, mouth, armL, armR, legL, legR, shadowMesh }
    };
  }

  // -------------------------------------------------------------------
  // Scene / DOM
  // -------------------------------------------------------------------

  function buildScene() {
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(32, STAGE_W / STAGE_H, 0.1, 100);
    camera.position.set(0, 0.25, 6.2);
    camera.lookAt(0, 0, 0);

    scene.add(new THREE.AmbientLight(0xffffff, 0.7));
    const key = new THREE.DirectionalLight(0xffffff, 0.85);
    key.position.set(2.2, 3, 4);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.25);
    rim.position.set(-2, -1, -3);
    scene.add(rim);

    rig = buildRig(skinFor(characterId));
    scene.add(rig.group);
    scene.add(rig.parts.shadowMesh);
  }

  function buildPet() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'studyverse-companion-pet-host';
    Object.assign(host.style, {
      all: 'initial',
      position: 'fixed',
      zIndex: '2147483647',
      bottom: '18px',
      right: '18px',
      width: 'auto',
      height: 'auto',
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto'
    });
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .stage {
        position: relative;
        width: ${STAGE_W}px; height: ${STAGE_H}px;
        cursor: grab;
        transform: scale(var(--pet-scale, 1));
        transform-origin: bottom right;
      }
      .stage.is-dragging { cursor: grabbing; }
      canvas { display: block; width: 100%; height: 100%; }
      .bubble {
        position: absolute; bottom: ${STAGE_H - 6}px; left: 50%; transform: translateX(-50%) translateY(6px);
        background: #FFFFFF; color: #1A1A1A; font: 600 11px/1.3 -apple-system, system-ui, sans-serif;
        padding: 7px 10px; border-radius: 12px; max-width: 160px; white-space: normal;
        box-shadow: 0 6px 16px rgba(0,0,0,0.18); opacity: 0; pointer-events: none;
        transition: opacity 0.25s ease, transform 0.25s ease;
      }
      .bubble::after { content: ''; position: absolute; bottom: -5px; left: 50%; margin-left: -5px; border: 5px solid transparent; border-top-color: #FFFFFF; }
      .bubble.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }
      .close-btn {
        position: absolute; top: -4px; left: -4px; width: 18px; height: 18px; border-radius: 50%;
        background: rgba(0,0,0,0.5); color: #fff; border: none; font-size: 11px; line-height: 18px;
        cursor: pointer; opacity: 0.45; transition: opacity 0.15s ease, background 0.15s ease; padding: 0; z-index: 2;
      }
      .close-btn:hover { opacity: 1; background: rgba(0,0,0,0.75); }
      .stage:hover .close-btn { opacity: 0.9; }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'stage';
    wrap.style.setProperty('--pet-scale', String(sizeScale));
    wrap.innerHTML = `
      <div class="bubble"></div>
      <button class="close-btn" title="Disable companion (turn it back on anytime in Settings)">\u2715</button>
    `;
    const canvas = document.createElement('canvas');
    canvas.width = STAGE_W;
    canvas.height = STAGE_H;
    wrap.appendChild(canvas);

    shadow.appendChild(style);
    shadow.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);

    els = { stage: wrap, canvas, bubble: wrap.querySelector('.bubble'), closeBtn: wrap.querySelector('.close-btn') };

    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(STAGE_W, STAGE_H, false);

    buildScene();
    clock = new THREE.Clock();

    els.closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hidePetForSession();
      // Persist the choice — otherwise the tooltip's "toggle back on in
      // Settings" promise would be a lie, since a plain session-hide comes
      // right back on the next page load. Read-modify-write so we don't
      // clobber any other settings field a different context just wrote.
      chrome.storage.local.get('settings', (result) => {
        const settings = result.settings || {};
        chrome.storage.local.set({ settings: { ...settings, companionEnabled: false } });
      });
    });

    setupEyeTracking();
    setupDrag(wrap);
    wrap.addEventListener('click', () => {
      if (dragState && dragState.moved) return; // don't jump right after a drag
      triggerAction('jump', 0.55);
    });

    document.addEventListener('visibilitychange', onVisibilityChange);

    scheduleIdleWalk();
    scheduleStretch();
    startLoop();
  }

  function removePet() {
    stopLoop();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    clearTimeout(walkTimer);
    clearTimeout(stretchTimer);
    disposeScene();
    if (host) { host.remove(); }
    host = null; shadow = null; els = {}; rig = null; scene = null; camera = null; renderer = null; clock = null;
    lastMood = null;
  }

  function disposeScene() {
    if (!scene) return;
    scene.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
    if (renderer) renderer.dispose();
  }

  function hidePetForSession() {
    if (host) host.style.display = 'none';
    stopLoop();
  }

  function onVisibilityChange() {
    if (document.hidden) stopLoop();
    else if (host && host.style.display !== 'none') startLoop();
  }

  // -------------------------------------------------------------------
  // Animation loop
  // -------------------------------------------------------------------

  function triggerAction(name, duration) {
    if (!clock) return;
    action = { name, start: clock.getElapsedTime(), duration };
  }

  function startLoop() {
    if (rafId) return;
    const step = () => {
      rafId = requestAnimationFrame(step);
      render();
    };
    rafId = requestAnimationFrame(step);
  }

  function stopLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
  }

  function render() {
    if (!rig || !renderer || !scene || !camera || !clock) return;
    const t = clock.getElapsedTime();
    const p = rig.parts;
    const g = rig.group;

    // Reset per-frame transforms that different states might set.
    g.rotation.set(0, 0, 0);
    g.position.y = -0.05;
    g.scale.setScalar(0.92);
    p.armL.rotation.set(0, 0, 0.24);
    p.armR.rotation.set(0, 0, -0.24);

    // Baseline mood motion.
    if (lastMood === 'sleeping') {
      g.position.y += Math.sin(t * 1.1) * 0.03 - 0.1;
      g.rotation.z = -0.16 + Math.sin(t * 1.1) * 0.02;
      p.eyeL.scale.y = p.eyeR.scale.y = 0.12;
    } else {
      p.eyeL.scale.y = p.eyeR.scale.y = t < blinkUntil ? 0.12 : 1;
      if (lastMood === 'distracted') {
        g.rotation.z = Math.sin(t * 15) * 0.09;
      } else {
        g.position.y += Math.sin(t * 2.4) * 0.05;
        g.rotation.y = Math.sin(t * 0.8) * 0.12;
      }
    }

    // Walking leg-swing (position/left is driven separately by walkTo()).
    if (walkingAnim) {
      p.legL.rotation.x = Math.sin(t * 9) * 0.55;
      p.legR.rotation.x = Math.sin(t * 9 + Math.PI) * 0.55;
    } else {
      p.legL.rotation.x = 0;
      p.legR.rotation.x = 0;
    }

    // Transient one-off action layered on top.
    if (action) {
      const elapsed = t - action.start;
      const progress = Math.min(1, elapsed / action.duration);
      if (action.name === 'jump') {
        g.position.y += Math.sin(Math.PI * progress) * 1.15;
        const squish = 1 + Math.sin(Math.PI * progress) * 0.12;
        g.scale.x = 0.92 / squish; g.scale.y = 0.92 * squish; g.scale.z = 0.92 / squish;
      } else if (action.name === 'dance') {
        g.rotation.z = Math.sin(elapsed * 10) * 0.22;
        g.position.y += Math.abs(Math.sin(elapsed * 10)) * 0.18;
        p.armL.rotation.z = 0.24 + Math.sin(elapsed * 11) * 0.9;
        p.armR.rotation.z = -0.24 - Math.sin(elapsed * 11 + Math.PI) * 0.9;
      } else if (action.name === 'wave') {
        p.armR.rotation.z = -0.24 - (Math.sin(elapsed * 9) * 0.5 + 0.5) * 1.1;
      } else if (action.name === 'stretch') {
        const s = 1 + Math.sin(Math.PI * progress) * 0.22;
        g.scale.y = 0.92 * s;
        g.scale.x = g.scale.z = 0.92 / Math.sqrt(s);
        g.position.y -= Math.sin(Math.PI * progress) * 0.12;
      }
      if (progress >= 1) action = null;
    }

    // Eyes track the cursor.
    p.pupilL.position.x = -0.27 + mouseNX * 0.055;
    p.pupilL.position.y = -0.01 + mouseNY * 0.045;
    p.pupilR.position.x = 0.27 + mouseNX * 0.055;
    p.pupilR.position.y = -0.01 + mouseNY * 0.045;

    if (t > nextBlinkAt && lastMood !== 'sleeping') {
      blinkUntil = t + 0.14;
      nextBlinkAt = t + 2.5 + Math.random() * 3.5;
    }

    renderer.render(scene, camera);
  }

  // -------------------------------------------------------------------
  // Behaviors
  // -------------------------------------------------------------------

  function setMood(mood) {
    if (mood === lastMood) return;
    lastMood = mood;
  }

  let companionVoiceEnabled = false;

  // Content scripts here aren't loaded as ES modules (see the file header
  // comment on the three.module.js dynamic import), so this can't statically
  // `import` shared/companionVoice.js — it's the same ~6-line wrapper
  // duplicated rather than adding a web_accessible_resources entry for
  // something this small.
  function speakAloud(text) {
    if (!companionVoiceEnabled || !text || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    window.speechSynthesis.speak(utterance);
  }

  function speak(text, ms = 2600) {
    if (!els.bubble) return;
    els.bubble.textContent = text;
    els.bubble.classList.add('is-visible');
    clearTimeout(speak._t);
    speak._t = setTimeout(() => { if (els.bubble) els.bubble.classList.remove('is-visible'); }, ms);
    speakAloud(text);
  }

  function scheduleStretch() {
    clearTimeout(stretchTimer);
    const delay = 4 * 60 * 1000 + Math.random() * 3 * 60 * 1000; // ~4-7 min
    stretchTimer = setTimeout(() => {
      if (companionEnabled && !dragState) triggerAction('stretch', 1.2);
      scheduleStretch();
    }, delay);
  }

  // Walks from the current spot to a random new spot along the bottom of
  // the viewport, playing the leg-walk animation for the duration, then
  // returns to idle. Skipped while distracted/paused/sleeping so it
  // doesn't wander off while "asleep".
  function scheduleIdleWalk() {
    clearTimeout(walkTimer);
    const delay = 30000 + Math.random() * 45000; // 30-75s
    walkTimer = setTimeout(() => {
      if (companionEnabled && !dragState && lastMood === 'studying') walkTo(randomX());
      scheduleIdleWalk();
    }, delay);
  }

  function randomX() {
    const maxX = window.innerWidth - STAGE_W - 10;
    return Math.max(10, Math.round(Math.random() * maxX));
  }

  function walkTo(targetLeft) {
    if (!host || !rig) return;
    const startLeft = host.getBoundingClientRect().left;
    const distance = Math.abs(targetLeft - startLeft);
    const duration = Math.min(4000, Math.max(900, distance * 9));
    walkingAnim = true;
    rig.group.rotation.y = targetLeft < startLeft ? Math.PI : 0;
    host.style.transition = `left ${duration}ms linear`;
    host.style.right = 'auto';
    host.style.left = `${startLeft}px`;
    void host.offsetWidth; // force reflow so the transition animates from startLeft
    host.style.left = `${targetLeft}px`;
    setTimeout(() => {
      walkingAnim = false;
      if (rig) rig.group.rotation.y = 0;
      if (host) host.style.transition = '';
    }, duration + 50);
  }

  function setupEyeTracking() {
    let raf = null;
    document.addEventListener('mousemove', (e) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        if (!host) return;
        const rect = host.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height * 0.35;
        mouseNX = Math.max(-1, Math.min(1, (e.clientX - cx) / 300));
        mouseNY = Math.max(-1, Math.min(1, -(e.clientY - cy) / 300));
      });
    }, { passive: true });
  }

  function setupDrag(wrap) {
    wrap.addEventListener('mousedown', (e) => {
      if (e.target.closest('.close-btn')) return;
      const rect = host.getBoundingClientRect();
      dragState = { startX: e.clientX, startY: e.clientY, origLeft: rect.left, origTop: rect.top, moved: false };
      host.style.transition = '';
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      wrap.classList.add('is-dragging');
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragState) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragState.moved = true;
      const newLeft = Math.max(0, Math.min(window.innerWidth - STAGE_W, dragState.origLeft + dx));
      const newTop = Math.max(0, Math.min(window.innerHeight - STAGE_H, dragState.origTop + dy));
      host.style.left = `${newLeft}px`;
      host.style.top = `${newTop}px`;
    });
    document.addEventListener('mouseup', () => {
      if (!dragState) return;
      wrap.classList.remove('is-dragging');
      // Snap to whichever screen edge (left/right) is nearer, like a pet
      // settling into a corner, rather than leaving it mid-air anywhere.
      const rect = host.getBoundingClientRect();
      const snapRight = window.innerWidth - rect.right < rect.left;
      host.style.transition = 'left 0.3s ease, right 0.3s ease';
      if (snapRight) {
        host.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
        host.style.left = 'auto';
      } else {
        host.style.left = `${Math.max(8, rect.left)}px`;
        host.style.right = 'auto';
      }
      setTimeout(() => { if (host) host.style.transition = ''; }, 320);
      dragState = null;
    });
  }

  // -------------------------------------------------------------------
  // Mission-state reactions
  // -------------------------------------------------------------------

  function reactToMission() {
    const mood = getMood();
    setMood(mood);

    if (mood === 'distracted') {
      if (distractedSinceTs === null) {
        distractedSinceTs = Date.now();
        triggerAction('wave', 2);
        speak("📢 pdaiiiiiiii krloo bhaiiiiiii!", 5000);
      }
      if (reminderShownFor !== distractedSinceTs && Date.now() - distractedSinceTs > 15000) {
        reminderShownFor = distractedSinceTs;
        triggerAction('wave', 1.4);
        speak(REMINDER_MESSAGES[Math.floor(Math.random() * REMINDER_MESSAGES.length)], 4500);
      }
    } else {
      distractedSinceTs = null;
    }
  }

  function reactToHistory(history) {
    const len = Array.isArray(history) ? history.length : 0;
    if (missionHistoryLen === null) { missionHistoryLen = len; return; } // first load, not a new completion
    if (len > missionHistoryLen) {
      const last = history[len - 1];
      missionHistoryLen = len;
      if (last && last.status !== 'abandoned') {
        triggerAction('dance', 2.4);
        speak(CELEBRATE_MESSAGES[Math.floor(Math.random() * CELEBRATE_MESSAGES.length)], 2400);
      }
    } else {
      missionHistoryLen = len;
    }
  }

  // -------------------------------------------------------------------
  // Visibility + settings
  // -------------------------------------------------------------------

  function refresh() {
    if (companionEnabled) {
      buildPet();
      if (host) { host.style.display = ''; if (!document.hidden) startLoop(); }
      reactToMission();
    } else {
      removePet();
    }
  }

  function applySettings(settings) {
    companionEnabled = settings.companionEnabled !== false && settings.companionStyle === '3d';
    companionVoiceEnabled = settings.companionVoiceEnabled === true;
    const nextCharacter = settings.companionCharacter || 'cat';
    const sizeMap = { sm: 0.72, md: 1, lg: 1.35 };
    const nextSize = sizeMap[settings.companionSize] || 1;
    const needsRebuild = host && (nextCharacter !== characterId || nextSize !== sizeScale);
    characterId = nextCharacter;
    sizeScale = nextSize;
    if (needsRebuild) removePet(); // character/size change needs a fresh rig — cheap since it's just geometry, not a network asset
    refresh();
    if (els.stage) els.stage.style.setProperty('--pet-scale', String(sizeScale));
  }

  function loadInitialState() {
    chrome.storage.local.get(['currentMission', 'settings', 'missionHistory'], (result) => {
      currentMission = result.currentMission || null;
      missionHistoryLen = Array.isArray(result.missionHistory) ? result.missionHistory.length : 0;
      applySettings(result.settings || {});
    });
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.currentMission) {
        currentMission = changes.currentMission.newValue || null;
        reactToMission();
      }
      if (changes.missionHistory) {
        reactToHistory(changes.missionHistory.newValue || []);
      }
      if (changes.settings) {
        applySettings(changes.settings.newValue || {});
      }
    });
    loadInitialState();
  } catch (err) {
    // chrome.storage unavailable (e.g. extension reloaded mid-page-life) — fail silently.
  }
})();
