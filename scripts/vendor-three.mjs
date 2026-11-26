// Prepara as dependências de terceiros servidas estaticamente em dist/vendor/.
// - three@<versão do package.json>: three.module.js, three.core.js e OrbitControls.js,
//   minificados com terser (o pacote 0.186.x não publica mais builds .min.js).
//   Os nomes de arquivo e o import relativo usados por dist/experience3d/ são mantidos.
// - dist/vendor/geometry/: clipper-lib (minificado aqui) e proj4 (dist oficial, já minificado).
// Uso: npm ci && npm run vendor:three
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { minify } from 'terser';

const root = new URL('../', import.meta.url);
const modules = new URL('node_modules/', root);
const pkgVersion = async (name) => JSON.parse(await readFile(new URL(`${name}/package.json`, modules), 'utf8')).version;

async function minifyCode(code, { module = false, banner = '' } = {}) {
  const result = await minify(code, {
    module,
    ecma: 2020,
    compress: { passes: 2 },
    mangle: true,
    format: { comments: false, preamble: banner.trim() },
  });
  return `${result.code}\n`;
}

// three.js
const three = new URL('three/', modules);
const threeDestination = new URL('dist/vendor/three/', root);
const threeVersion = await pkgVersion('three');
const threeBanner = `/** three@${threeVersion} (minificado de node_modules/three via scripts/vendor-three.mjs) | @license Copyright 2010-2026 Three.js Authors | SPDX-License-Identifier: MIT */`;
await mkdir(threeDestination, { recursive: true });
await writeFile(new URL('package.json', threeDestination), '{"type":"module","private":true}\n');
for (const name of ['three.module.js', 'three.core.js']) {
  const code = await readFile(new URL(`build/${name}`, three), 'utf8');
  await writeFile(new URL(name, threeDestination), await minifyCode(code, { module: true, banner: threeBanner }));
}
const controls = (await readFile(new URL('examples/jsm/controls/OrbitControls.js', three), 'utf8'))
  .replace("from 'three'", "from './three.module.js'");
await writeFile(new URL('OrbitControls.js', threeDestination), await minifyCode(controls, { module: true, banner: threeBanner }));
await copyFile(new URL('LICENSE', three), new URL('LICENSE', threeDestination));
await writeFile(
  new URL('VERSION', threeDestination),
  `three@${threeVersion}\nMinificado com terser a partir de node_modules/three/build/*.js.\nOrbitControls: import mapped to the local module.\n`,
);

// Geometria (scripts clássicos com globais ClipperLib e proj4)
const geometryDestination = new URL('dist/vendor/geometry/', root);
await mkdir(geometryDestination, { recursive: true });
const clipperVersion = await pkgVersion('clipper-lib');
const clipper = await readFile(new URL('clipper-lib/clipper.js', modules), 'utf8');
await writeFile(
  new URL('clipper.js', geometryDestination),
  await minifyCode(clipper, {
    banner: `/* clipper-lib@${clipperVersion} (npm, Javascript Clipper 6.4.2.2 de Angus Johnson/Timo), minificado com terser via scripts/vendor-three.mjs. Boost Software License 1.0 - ver CLIPPER-LICENSE.txt */`,
  }),
);
const proj4Version = await pkgVersion('proj4');
const proj4 = await readFile(new URL('proj4/dist/proj4.js', modules), 'utf8');
await writeFile(
  new URL('proj4.js', geometryDestination),
  `/* proj4@${proj4Version} (npm, dist/proj4.js oficial, já minificado). MIT - ver PROJ4-LICENSE.md */\n${proj4}`,
);

console.log(`three ${threeVersion}, clipper-lib ${clipperVersion} e proj4 ${proj4Version} preparados em dist/vendor/`);
