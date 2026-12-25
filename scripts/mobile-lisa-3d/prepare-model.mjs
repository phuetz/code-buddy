// Offline preparation only. Never run by the PWA or on server startup.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, resample, meshopt, textureCompress } from '@gltf-transform/functions';
import { MeshoptEncoder, MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const input = process.argv[2];
if (!input) throw new Error('Usage: npm run prepare-model -- /path/to/lisa-d-salut.glb');
const output = fileURLToPath(new URL('../../src/server/mobile/lisa-3d/lisa-mobile.glb', import.meta.url));
const original = await readFile(input);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});
const doc = await io.read(input);
const root = doc.getRoot();
// The source extras contain an absolute workstation path; none is shipped.
for (const property of [...root.listNodes(), ...root.listMeshes(), ...root.listMaterials()]) property.setExtras({});
const primitive = root.listMeshes()[0].listPrimitives()[0];
const positions = primitive.getAttribute('POSITION');
const buffer = root.listBuffers()[0];
const mouth = new Float32Array(positions.getCount() * 3);
const blink = new Float32Array(mouth.length);
let mouthVertices = 0;
let blinkVertices = 0;
for (let i = 0; i < positions.getCount(); i++) {
  const [x, y, z] = positions.getElement(i, []);
  const front = Math.max(0, Math.min(1, (z - 0.065) / 0.025));
  // Landmarks read on the actual front orthographic rendering of this witness.
  // Recalibrate these model-space positions when replacing the provisional GLB.
  const mw = Math.exp(-((x / 0.032) ** 4) - (((y - 1.502) / 0.020) ** 4)) * front;
  // Soft jaw opening; this technical witness has no separate lips or teeth.
  mouth[i * 3 + 1] = -0.018 * mw * (y < 1.505 ? 1 : 0.12);
  mouth[i * 3 + 2] = 0.002 * mw;
  const ew = Math.exp(-(((Math.abs(x) - 0.029) / 0.018) ** 4) - (((y - 1.574) / 0.014) ** 4)) * front;
  blink[i * 3 + 1] = (1.574 - y) * ew * 0.92;
  if (mw > 0.05) mouthVertices++;
  if (ew > 0.05) blinkVertices++;
}
for (const [name, array] of [['mouthOpen', mouth], ['blink', blink]]) {
  primitive.addTarget(doc.createPrimitiveTarget(name).setAttribute('POSITION',
    doc.createAccessor(name, buffer).setType('VEC3').setArray(array)));
}
root.listMeshes()[0].setWeights([0, 0]).setExtras({ targetNames: ['mouthOpen', 'blink'] });
await doc.transform(dedup(), prune(), resample(), textureCompress({
  encoder: sharp, targetFormat: 'webp', resize: [1024, 1024], quality: 88,
}), meshopt({ encoder: MeshoptEncoder, level: 'high' }));
await io.write(output, doc);
const bytes = await readFile(output);
const manifest = {
  sourceSha256: createHash('sha256').update(original).digest('hex'),
  outputSha256: createHash('sha256').update(bytes).digest('hex'),
  sourceBytes: original.length, outputBytes: bytes.length,
  triangles: primitive.getIndices().getCount() / 3,
  bones: root.listSkins()[0].listJoints().length,
  animations: root.listAnimations().map(a => a.getName()),
  texture: '1024 × 1024 WebP, quality 88', mouthVertices, blinkVertices,
  provisional: true, styleDValidated: false,
  facialAnimation: 'Approximate geometric morphs, no visemes or separate eyeballs.',
  extensions: root.listExtensionsUsed().map(e => e.extensionName),
};
await writeFile(output.replace('.glb', '.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
