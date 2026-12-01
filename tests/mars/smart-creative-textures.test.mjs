import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as three from "three";

function load(name, modules, globals = {}, extraExports = "") {
  const source = readFileSync(new URL(
    `../../src/core/mars/planetmap/${name}`, import.meta.url,
  ), "utf8");
  const { outputText } = ts.transpileModule(source + extraExports, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports, queueMicrotask, setTimeout, clearTimeout,
    require: (id) => {
      assert.ok(id in modules, `unexpected module: ${id}`);
      return modules[id];
    },
    ...globals,
  });
  return exports;
}

function makeCache() {
  const timers = new Map();
  let timerId = 0;
  const { MarsCreativeTextureCache } = load("MarsCreativeTextureCache.ts", { three }, {
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  const requests = [];
  const cache = new MarsCreativeTextureCache((url) => new Promise((resolve, reject) => {
    requests.push({ url, resolve, reject });
  }));
  const retry = () => {
    assert.equal(timers.size, 1);
    const [[id, callback]] = timers;
    timers.delete(id);
    callback();
  };
  return { cache, requests, retry, timers };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function trackTexture() {
  const texture = new three.Texture({ naturalWidth: 320, naturalHeight: 160 });
  let disposals = 0;
  texture.addEventListener("dispose", () => disposals++);
  return { texture, disposals: () => disposals };
}

test("the exact URL is shared until its last lease releases", async () => {
  const { cache, requests } = makeCache();
  const url = "https://example.invalid/public.png?version=1";
  const received = [];
  const releaseFirst = cache.acquire(url, (texture) => received.push(texture));
  const releaseSecond = cache.acquire(url, (texture) => received.push(texture));
  await flush();
  assert.deepEqual(requests.map((request) => request.url), [url]);
  const loaded = trackTexture();
  requests[0].resolve(loaded.texture);
  await flush();
  assert.deepEqual(received, [loaded.texture, loaded.texture]);
  releaseFirst();
  assert.equal(loaded.disposals(), 0);
  releaseSecond();
  releaseSecond();
  assert.equal(loaded.disposals(), 1);
});

test("the queue drops invisible work and keeps an abandoned in-flight slot until completion", async () => {
  const { cache, requests } = makeCache();
  const delivered = [];
  const releaseA = cache.acquire("a", () => assert.fail("released consumer"));
  const releaseB = cache.acquire("b", (texture) => delivered.push(texture));
  const releaseC = cache.acquire("c", () => assert.fail("released consumer"));
  const releaseD = cache.acquire("d", (texture) => delivered.push(texture));
  await flush();
  assert.deepEqual(requests.map((request) => request.url), ["a", "b"]);
  releaseA();
  releaseC();
  await flush();
  assert.equal(requests.length, 2);

  const abandoned = trackTexture();
  requests[0].resolve(abandoned.texture);
  await flush();
  assert.equal(abandoned.disposals(), 1);
  assert.equal(delivered.length, 0);
  assert.deepEqual(requests.map((request) => request.url), ["a", "b", "d"]);
  const b = trackTexture();
  const d = trackTexture();
  requests[1].resolve(b.texture);
  requests[2].resolve(d.texture);
  await flush();
  assert.deepEqual(delivered, [b.texture, d.texture]);
  releaseB();
  releaseD();
  assert.equal(b.disposals(), 1);
  assert.equal(d.disposals(), 1);
});

test("failed requests retry, and a new lease can recover after the retry budget is exhausted", async () => {
  const { cache, requests, retry, timers } = makeCache();
  const received = [];
  const release = cache.acquire("a", (texture) => received.push(texture));
  for (let attempt = 0; attempt < 3; attempt++) {
    await flush();
    requests[attempt].reject(new Error("request failed"));
    await flush();
    if (attempt < 2) retry();
  }
  assert.equal(timers.size, 0);
  assert.deepEqual(received, []);
  const releaseNew = cache.acquire("a", (texture) => received.push(texture));
  await flush();
  const loaded = trackTexture();
  requests[3].resolve(loaded.texture);
  await flush();
  assert.deepEqual(received, [loaded.texture, loaded.texture]);
  release();
  releaseNew();
  assert.equal(loaded.disposals(), 1);
});

const grid = { gridWidth: 1000, gridHeight: 1000 };
const radius = 2;
const url = "https://example.invalid/approved.png";
const allocation = { allocation_id: "territory", x_start: 490, y_start: 490, width: 20, height: 20,
  creative_image_url: url };
const center = new three.Vector3(0, 0, radius * 1.002);

function overlayHarness({ hovered = null } = {}) {
  const { cache, requests } = makeCache();
  const frames = [];
  let effects = [];
  let time = 0;
  const events = [];
  const canvases = [];
  let stateIndex = 0;
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = { calls: [], getContext: () => ({
        fillRect: (...args) => canvas.calls.push(args),
        fillText: (...args) => canvas.calls.push(args),
      }) };
      canvases.push(canvas);
      return canvas;
    },
  });
  const jsx = (type, props) => ({ type, props });
  const useEffect = (effect) => effects.push(effect);
  const modules = load("MarsPixelOverlay.tsx", {
    three,
    react: {
      useEffect, useLayoutEffect: useEffect, useMemo: (factory) => factory(),
      useRef: (current) => ({ current }),
      useState: (value) => [stateIndex++ === 0 ? hovered : value, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: Symbol("fragment") },
    "@react-three/fiber": {
      useFrame: (fn) => frames.push(fn), useThree: (selector) => selector({ gl: {} }),
    },
    "../MarsPixelNetworkService": { recordMarsPixelAdEvent: (...event) => events.push(event) },
    "../../language": { useLanguage: () => ({ t: (key) => key }) },
    "./MarsPixelGridMapper": load("MarsPixelGridMapper.ts", {}),
    "./MarsPixelTerritoryColors": load("MarsPixelTerritoryColors.ts", {}),
    "./MarsCreativeMedia": load("MarsCreativeMedia.ts", { three }),
    "./MarsCreativeTextureCache": { getMarsCreativeTextureCache: () => cache },
    "@react-three/drei": { Html: () => {} },
  }, {
    document, performance: { now: () => time },
    window: { matchMedia: () => Object.assign(new EventTarget(), { matches: false }) },
  }, "\nexport { MarsTerritoryCreative, MarsTerritoryLight };");

  const commit = () => {
    const pending = effects;
    effects = [];
    const cleanups = pending.map((effect) => effect());
    return () => cleanups.reverse().forEach((cleanup) => cleanup?.());
  };
  function mountOverlay(overrides = {}) {
    const tree = modules.MarsPixelOverlay({
      radius, ...grid, gridVersion: 1, allocations: [allocation], reservedZones: [], visible: true, ...overrides,
    });
    const [surface, platesNode] = tree.props.children;
    const surfaceMaterial = new three.ShaderMaterial({ uniforms: surface.props.children.at(-1).props.uniforms });
    surface.props.children.at(-1).props.ref.current = surfaceMaterial;
    const planet = new three.Group();
    const plates = new three.Group();
    planet.add(plates);
    platesNode.props.ref.current = plates;
    const [territoryNode] = platesNode.props.children;
    const territory = new three.Group();
    territory.position.copy(territoryNode.props.position);
    plates.add(territory);
    territoryNode.props.ref(territory);
    const [light, creative] = territoryNode.props.children;
    return { planet, territory, lightProps: light.props, creativeProps: creative.props,
      cardNode: tree.props.children[2][0]?.props.children, unmount: commit() };
  }
  function mountCreative(territory, props) {
    const node = modules.MarsTerritoryCreative(props);
    const materialNode = node.props.children;
    const material = new three.ShaderMaterial({ uniforms: materialNode.props.uniforms });
    const mesh = new three.Mesh(node.props.geometry, material);
    territory.add(mesh);
    node.props.ref.current = mesh;
    materialNode.props.ref.current = material;
    const cleanup = commit();
    return { mesh, material, unmount() { cleanup(); territory.remove(mesh); } };
  }
  const camera = new three.PerspectiveCamera(35, 1, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  function frame(now = 0) {
    time = now;
    camera.updateMatrixWorld();
    frames[0]({ camera, size: { height: 600 } });
  }
  return { ...modules, cache, requests, camera, events, canvases, commit, mountOverlay, mountCreative, frame, document };
}

test("creative requests wait for an eligible frame and follow rotation, zoom and planet transforms", async () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  const creative = h.mountCreative(overlay.territory, overlay.creativeProps);
  await flush();
  assert.equal(h.requests.length, 0);

  overlay.planet.rotation.y = Math.PI;
  h.frame();
  overlay.planet.rotation.y = 0.65;
  h.camera.zoom = 4;
  h.camera.updateProjectionMatrix();
  h.frame();
  await flush();
  assert.equal(h.requests.length, 0);

  overlay.planet.scale.setScalar(1.1);
  h.camera.zoom = 1;
  h.camera.lookAt(0.9, 0, 0);
  h.camera.updateProjectionMatrix();
  h.frame();
  await flush();
  assert.deepEqual(h.requests.map((request) => request.url), [url]);
  const loaded = trackTexture();
  h.requests[0].resolve(loaded.texture);
  await flush();
  assert.equal(creative.material.uniforms.creative.value, loaded.texture);
  assert.equal(creative.material.uniforms.imageAspect.value, 2);

  overlay.planet.visible = false;
  h.frame();
  assert.equal(creative.material.uniforms.creative.value, null);
  assert.equal(loaded.disposals(), 1);
  creative.unmount();
  overlay.unmount();
});

test("a large visible edge can load when the center is outside the viewport", async () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay({ allocations: [{ ...allocation, x_start: 475, width: 100 }] });
  const creative = h.mountCreative(overlay.territory, overlay.creativeProps);
  h.camera.zoom = 4;
  h.camera.updateProjectionMatrix();
  h.camera.updateMatrixWorld();
  assert.ok(overlay.territory.getWorldPosition(new three.Vector3()).project(h.camera).x > 1);
  h.frame();
  await flush();
  assert.equal(h.requests.length, 1);
  creative.unmount();
  overlay.unmount();
  h.requests[0].resolve(trackTexture().texture);
  await flush();
});

test("replacing a URL or unmounting cannot attach late textures", async () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  const old = h.mountCreative(overlay.territory, overlay.creativeProps);
  h.frame();
  await flush();
  old.unmount();
  const replacement = h.mountCreative(overlay.territory, {
    ...overlay.creativeProps, allocation: { ...allocation, creative_image_url: url + "?new" },
  });
  h.frame();
  await flush();
  const stale = trackTexture();
  h.requests[0].resolve(stale.texture);
  await flush();
  assert.equal(old.material.uniforms.hasImage.value, 0);
  assert.equal(replacement.material.uniforms.hasImage.value, 0);
  assert.equal(stale.disposals(), 1);
  replacement.unmount();
  overlay.unmount();
  const late = trackTexture();
  h.requests[1].resolve(late.texture);
  await flush();
  assert.equal(replacement.material.uniforms.hasImage.value, 0);
  assert.equal(late.disposals(), 1);
});

test("blank titles use the shared transparent texel and named titles keep the original canvas", () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  const empty = h.mountCreative(overlay.territory, {
    ...overlay.creativeProps, allocation: { ...allocation, creative_title: "   " },
  });
  assert.equal(h.canvases.length, 0);
  const fallback = empty.material.uniforms.titleMap.value;
  assert.equal(fallback, overlay.creativeProps.emptyTitleTexture);
  assert.equal(fallback.image.width, 1);
  assert.equal(fallback.image.height, 1);
  assert.deepEqual(Array.from(fallback.image.data), [0, 0, 0, 0]);
  let fallbackDisposals = 0;
  fallback.addEventListener("dispose", () => fallbackDisposals++);
  empty.unmount();
  assert.equal(fallbackDisposals, 0);

  const named = h.mountCreative(overlay.territory, {
    ...overlay.creativeProps, allocation: { ...allocation, creative_title: "A title" },
  });
  assert.equal(h.canvases.length, 1);
  assert.equal(h.canvases[0].width, 1024);
  assert.equal(h.canvases[0].height, 512);
  assert.deepEqual(h.canvases[0].calls, [[0, 384, 1024, 128], ["A title", 24, 448, 976]]);
  let disposals = 0;
  named.material.uniforms.titleMap.value.addEventListener("dispose", () => disposals++);
  named.unmount();
  overlay.unmount();
  assert.equal(disposals, 1);
  assert.equal(fallbackDisposals, 1);
});

test("creative geometry preserves purchased bounds, UV winding and raycast", () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  const creative = h.mountCreative(overlay.territory, overlay.creativeProps);
  const { geometry } = creative.mesh;
  assert.equal(geometry.boundingBox, null);
  const position = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  const columns = 6;
  const rows = 3;
  assert.equal(position.count, (columns + 1) * (rows + 1));
  const expectedIndices = [];
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= columns; x++) {
      const i = y * (columns + 1) + x;
      const latitude = (0.5 - (490 + 20 * y / rows) / 1000) * Math.PI;
      const longitude = ((490 + 20 * x / columns) / 1000 - 0.5) * Math.PI * 2;
      assert.equal(position.getX(i), Math.fround(Math.cos(latitude) * Math.sin(longitude) * radius * 1.002));
      assert.equal(position.getY(i), Math.fround(Math.sin(latitude) * (radius * 1.002)));
      assert.equal(position.getZ(i), Math.fround(Math.cos(latitude) * Math.cos(longitude) * (radius * 1.002) - center.z));
      assert.equal(uv.getX(i), Math.fround(x / columns));
      assert.equal(uv.getY(i), Math.fround(1 - y / rows));
      if (x < columns && y < rows) {
        expectedIndices.push(i, i + columns + 1, i + 1, i + 1, i + columns + 1, i + columns + 2);
      }
    }
  }
  assert.deepEqual(Array.from(geometry.index.array), expectedIndices);
  h.frame();
  const ray = new three.Raycaster(h.camera.position, new three.Vector3(0, 0, -1));
  assert.ok(ray.intersectObject(creative.mesh).length > 0);
  creative.unmount();
  overlay.unmount();
});

test("halo geometry preserves its centered footprint, territory UVs and noninteractive mesh", () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  const light = h.MarsTerritoryLight(overlay.lightProps);
  const cleanup = h.commit();
  const { geometry } = light.props;
  const position = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  const territoryUv = geometry.getAttribute("territoryUv");
  const size = 0.105 * Math.sqrt(8) * 1.72 * 1.105;
  const steps = Math.ceil(size / radius * 32);
  assert.equal(position.count, (steps + 1) ** 2);
  assert.deepEqual(Array.from(geometry.index.array.slice(0, 6)), [0, 1, steps + 1, 1, steps + 2, steps + 1]);
  const corner = new three.Vector3(-size / 2, -size / 2, radius).normalize().multiplyScalar(radius * 1.003);
  const expectedU = 0.5 + Math.atan2(corner.x, corner.z) * 1000 / (Math.PI * 2 * 20);
  const expectedV = 0.5 + Math.asin(corner.y / corner.length()) * 1000 / (Math.PI * 20);
  assert.equal(territoryUv.getX(0), Math.fround(expectedU));
  assert.equal(territoryUv.getY(0), Math.fround(expectedV));
  assert.equal(uv.getX(0), 0);
  assert.equal(uv.getY(0), 0);
  corner.sub(center);
  assert.deepEqual(Array.from(position.array.slice(0, 3)), [corner.x, corner.y, corner.z].map(Math.fround));
  const hits = [];
  light.props.raycast(new three.Raycaster(), hits);
  assert.deepEqual(hits, []);
  cleanup();
  overlay.unmount();
});

test("impressions retain zoom, visibility reset, one-second dwell and once-per-view rules", () => {
  const h = overlayHarness();
  const overlay = h.mountOverlay();
  h.camera.position.z = 7;
  h.frame(0);
  h.frame(1100);
  assert.deepEqual(h.events, []);
  h.camera.position.z = 5;
  h.frame(1200);
  h.frame(2199);
  assert.deepEqual(h.events, []);
  h.document.visibilityState = "hidden";
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.frame(2200);
  h.document.visibilityState = "visible";
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.frame(2300);
  h.frame(3299);
  assert.deepEqual(h.events, []);
  h.frame(3300);
  h.frame(5000);
  assert.deepEqual(h.events, [["territory", "impression"]]);
  overlay.unmount();
});

test("an owner-preview card starts its DOM image only when visible and stays out of the public cache", async () => {
  const h = overlayHarness({ hovered: allocation.allocation_id });
  const preview = "https://example.invalid/owner-preview.png";
  const overlay = h.mountOverlay({
    allocations: [{ ...allocation, creative_image_url: null }],
    ownerHoverPreview: { allocation_id: allocation.allocation_id, creative_status: "active", image_url: preview },
  });
  const creative = h.mountCreative(overlay.territory, overlay.creativeProps);
  const cardStyle = { ...overlay.cardNode.props.style };
  let displayWrites = 0;
  const style = new Proxy(cardStyle, {
    set(target, key, value) { displayWrites++; target[key] = value; return true; },
  });
  overlay.cardNode.props.ref({ style });
  const mediaNode = overlay.cardNode.props.children.find(
    (child) => child?.props?.className === "mars-pixel-territory-hover-card__media",
  ).props.children;
  assert.equal(mediaNode.props.src, undefined);
  const attributes = new Map();
  mediaNode.props.ref({
    hasAttribute: (name) => attributes.has(name),
    setAttribute: (name, value) => attributes.set(name, value),
  });

  overlay.planet.rotation.y = Math.PI;
  h.frame();
  assert.equal(attributes.size, 0);
  assert.equal(displayWrites, 0);
  overlay.planet.rotation.y = 0;
  h.frame();
  h.frame();
  await flush();
  assert.equal(attributes.get("src"), preview);
  assert.equal(displayWrites, 1);
  assert.equal(h.requests.length, 0);
  creative.unmount();
  overlay.unmount();
});

test("renderer caches isolate the same public URL and a loader error disposes its placeholder", async () => {
  const requests = [];
  class TextureLoader {
    load(url, success, _progress, error) {
      const tracked = trackTexture();
      requests.push({ url, success, error, ...tracked });
      return tracked.texture;
    }
  }
  const { getMarsCreativeTextureCache } = load("MarsCreativeTextureCache.ts", {
    three: { ...three, TextureLoader },
  });
  const renderer = {};
  const cache = getMarsCreativeTextureCache(renderer);
  assert.equal(cache, getMarsCreativeTextureCache(renderer));
  const otherCache = getMarsCreativeTextureCache({});
  assert.notEqual(cache, otherCache);

  const release = cache.acquire(url, () => assert.fail("failed texture"));
  const received = [];
  const otherRelease = otherCache.acquire(url, (texture) => received.push(texture));
  await flush();
  assert.deepEqual(requests.map((request) => request.url), [url, url]);
  requests[0].error(new Error("loader error"));
  requests[1].success(requests[1].texture);
  await flush();
  assert.equal(requests[0].disposals(), 1);
  assert.deepEqual(received, [requests[1].texture]);
  assert.equal(requests[1].texture.colorSpace, three.SRGBColorSpace);
  release();
  otherRelease();
  assert.equal(requests[0].disposals(), 1);
  assert.equal(requests[1].disposals(), 1);
});

const validUntil = 1_000_000;
const approvedSource = "a".repeat(64);
const currentRevision = {
  allocationId: allocation.allocation_id, creativeId: "creative",
  revision: "9007199254740993", approvedSourceSha256: approvedSource,
};
const publishedVariant = {
  ...currentRevision, sourceSha256: approvedSource, outputSha256: "b".repeat(64),
  status: "published", expiresAtMs: validUntil, mimeType: "image/webp", box: 256, quality: 55,
  width: 256, height: 128, url: "/api/mars-creative-media/opaque_lease_token",
};
const { selectMarsCreativeImage } = load("MarsCreativeMedia.ts", { three });
const selectVariant = (variant, now = validUntil - 1000, current = currentRevision) =>
  selectMarsCreativeImage(allocation.allocation_id, url, { mode: "trusted", current, variant }, now);

test("trusted media requires the exact active allocation, creative and bigint revision", () => {
  assert.equal(selectVariant(publishedVariant).variant, publishedVariant);
  assert.equal(selectVariant({ ...publishedVariant, revision: "9007199254740992" }), null);
  assert.equal(selectVariant({ ...publishedVariant, creativeId: "superseded" }), null);
  assert.equal(selectVariant({ ...publishedVariant, allocationId: "other" }), null);
  assert.equal(selectVariant(publishedVariant, validUntil - 1000, null), null);
});

test("a source hash mismatch or missing approval cannot authorize creative bytes", () => {
  assert.equal(selectVariant({ ...publishedVariant, sourceSha256: "c".repeat(64) }), null);
  assert.equal(selectVariant({ ...publishedVariant, approvedSourceSha256: "c".repeat(64) }), null);
  assert.equal(selectVariant({ ...publishedVariant, outputSha256: "" }), null);
});

test("revoked, expired and missing variants fail closed", () => {
  assert.equal(selectVariant(undefined), null);
  assert.equal(selectVariant(publishedVariant, validUntil), null);
  assert.equal(selectVariant({ ...publishedVariant, status: "revoked" }), null);
});

test("only the approved 256px profile and same-origin lease endpoint can be selected", () => {
  for (const overrides of [
    { width: 257 }, { height: 0 }, { width: 15.5 }, { box: 512 }, { quality: 75 },
    { mimeType: "image/png" }, { url }, { url: "//example.invalid/media" },
    { url: "/api/mars-creative-media/../permanent-object" },
    { url: "/api/mars-creative-media/opaque_lease_token?redirect=1" },
  ]) assert.equal(selectVariant({ ...publishedVariant, ...overrides }), null);
});

test("legacy mode retains the original image and enabled mode leaves the detail image intact", async () => {
  const legacy = selectMarsCreativeImage(allocation.allocation_id, url, { mode: "legacy" }, validUntil);
  assert.equal(legacy.url, url);
  assert.equal(legacy.variant, null);
  const h = overlayHarness();
  const overlay = h.mountOverlay({ trustedCreativeMedia: new Map() });
  const creative = h.mountCreative(overlay.territory, overlay.creativeProps);
  h.frame();
  await flush();
  assert.equal(h.requests.length, 0);
  assert.equal(overlay.creativeProps.allocation.creative_image_url, url);
  assert.equal(creative.material.uniforms.hasImage.value, 0);
  const mapSource = readFileSync(new URL(
    "../../src/core/mars/planetmap/MarsPlanetMap.tsx", import.meta.url,
  ), "utf8");
  assert.match(mapSource, /setCreativeImageUrl\(\s*detail\.image_url\s*\?\?\s*selectedPixel\.creative_image_url/);
  creative.unmount();
  overlay.unmount();
});

test("trusted fetch verifies bytes and decoded dimensions before creating a texture", async () => {
  const fixture = new Uint8Array([1, 2, 3]);
  const hash = await crypto.subtle.digest("SHA-256", fixture);
  const outputSha256 = Buffer.from(hash).toString("hex");
  let decoded = 0;
  let closed = 0;
  let width = publishedVariant.width;
  const { loadTrustedMarsCreative } = load("MarsCreativeMedia.ts", { three }, {
    crypto, Blob, AbortSignal,
    fetch: async (requestUrl, options) => {
      assert.equal(requestUrl, publishedVariant.url);
      assert.equal(options.cache, "no-store");
      assert.equal(options.redirect, "error");
      assert.ok(options.signal);
      return new Response(fixture, { headers: { "Content-Type": "image/webp" } });
    },
    createImageBitmap: async () => {
      decoded++;
      return { width, height: publishedVariant.height, close: () => closed++ };
    },
  });
  const variant = { ...publishedVariant, expiresAtMs: Date.now() + 30_000 };
  await assert.rejects(loadTrustedMarsCreative(variant), /hash mismatch/);
  assert.equal(decoded, 0);
  const texture = await loadTrustedMarsCreative({ ...variant, outputSha256 });
  assert.equal(texture.image.width, width);
  texture.dispose();
  assert.equal(closed, 1);
  width--;
  await assert.rejects(loadTrustedMarsCreative({ ...variant, outputSha256 }), /dimensions/);
  assert.equal(closed, 2);
});

test("a waiter joining a queued retry retains the existing retry budget", async () => {
  const { cache, requests, retry, timers } = makeCache();
  const release = cache.acquire("a", () => assert.fail("failed texture"));
  await flush();
  requests[0].reject(new Error("first failure"));
  await flush();
  retry();
  const releaseDuplicate = cache.acquire("a", () => assert.fail("failed texture"));
  await flush();
  requests[1].reject(new Error("second failure"));
  await flush();
  retry();
  await flush();
  requests[2].reject(new Error("third failure"));
  await flush();
  assert.equal(requests.length, 3);
  assert.equal(timers.size, 0);
  releaseDuplicate();
  release();
});

test("manifest is default-off at the caller and discards responses superseded on foregrounding", async (t) => {
  const caller = readFileSync(new URL("../../src/core/mars/planetmap/MarsPlanetMap.tsx", import.meta.url), "utf8");
  assert.match(caller, /import\.meta\.env\.VITE_MARS_TRUSTED_CREATIVE_MEDIA === "true"/);
  assert.match(caller, /trustedCreativeMedia=\{trustedCreativeMedia\}/);

  let effect;
  let state;
  const events = new Map();
  const target = {
    hidden: false,
    addEventListener: (event, callback) => events.set(event, callback),
    removeEventListener: (event) => events.delete(event),
  };
  const pending = [];
  const react = {
    useEffect: callback => { effect = callback; },
    useMemo: callback => callback(),
    useState: () => [state, value => { state = typeof value === "function" ? value(state) : value; }],
  };
  const media = load("MarsCreativeMedia.ts", { three });
  const { useMarsCreativeManifest } = load("useMarsCreativeManifest.ts", { react, "./MarsCreativeMedia": media }, {
    window: target, document: target, AbortController,
    fetch: (url, options) => new Promise(resolve => pending.push({ url, options, resolve })),
  });
  const allocationId = "00000000-0000-0000-0000-000000000003";
  const allocations = [{ allocation_id: allocationId }];
  assert.equal(useMarsCreativeManifest(allocations, false), undefined);
  assert.equal(effect(), undefined);
  assert.equal(pending.length, 0);

  assert.equal(useMarsCreativeManifest(allocations, true).size, 0);
  const cleanup = effect();
  t.after(cleanup);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[0].url, "/api/mars-creative-media/manifest?ids=" + allocationId);
  events.get("visibilitychange")();
  assert.equal(pending[0].options.signal.aborted, true);
  const hash = "a".repeat(64);
  const current = { allocationId, creativeId: "fixture", revision: "1", approvedSourceSha256: hash };
  const variant = { ...current, sourceSha256: hash, outputSha256: hash, mimeType: "image/webp",
    box: 256, quality: 55, width: 16, height: 8, status: "published", expiresAtMs: Date.now() + 90_000,
    url: "/api/mars-creative-media/fixture-token-0000" };
  const manifest = entries => ({
    ok: true, headers: new Headers({ "Content-Type": "application/json" }), json: async () => entries,
  });
  pending[1].resolve(manifest([]));
  await settle();
  pending[0].resolve(manifest([{ current, variant }]));
  await settle();
  assert.equal(useMarsCreativeManifest(allocations, true).size, 0);
  events.get("pageshow")();
  pending[2].resolve(manifest([{ current, variant }]));
  await settle();
  assert.equal(useMarsCreativeManifest(allocations, true).get(allocationId)?.variant, variant);
  target.hidden = true;
  events.get("visibilitychange")();
  assert.equal(useMarsCreativeManifest(allocations, true).size, 0);
});
