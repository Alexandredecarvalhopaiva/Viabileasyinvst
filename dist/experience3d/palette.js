/**
 * Identidade "Cota" para a maquete 3D: volumes em argila, vidros neutros discretos,
 * terreno em Atlântico suave com borda Atlântico e laranja reservado a envelope/cotas.
 */
export const COTA = Object.freeze({
  paper: 0xf7f6f2,
  surface: 0xffffff,
  ink: 0x0b1220,
  inkMuted: 0x475467,
  line: 0xe4e2da,
  lineStrong: 0x8e8b80,
  brand: 0x0e6b63,
  brandSoft: 0xe3f0ee,
  brandMid: 0x7fb3ac,
  orange: 0xf97316,
  // Argila da maquete
  clay: 0xe9e6dd,
  clayShadow: 0xc9c5b8,
  clayTop: 0xf4f2ec,
  clayDeep: 0xa9a597,
  // Vidro neutro, sem tom azul-esverdeado
  glass: 0x9ea6a8,
  // Vegetação em tons do Atlântico suave, sem competir com a argila
  leaf: 0xb4cdc8,
  leafDeep: 0x8fb3ac,
});

/** Converte uma cor autoral para o tom de argila equivalente, preservando claro/escuro. */
export function clayTone(color, kind = 'wall') {
  if (kind === 'glass') return COTA.glass;
  if (kind === 'landscape') return luminance(color) > .42 ? COTA.leaf : COTA.leafDeep;
  if (kind === 'slab') return COTA.clayTop;
  if (kind === 'wood') return COTA.clayShadow;
  if (kind === 'metal') return COTA.clayDeep;
  const value = luminance(color);
  if (kind === 'wall') return value >= .3 ? COTA.clay : COTA.clayShadow;
  if (value >= .8) return COTA.clayTop;
  if (value >= .6) return COTA.clay;
  if (value >= .3) return COTA.clayShadow;
  return COTA.clayDeep;
}

function luminance(color) {
  const r = (color >> 16 & 255) / 255, g = (color >> 8 & 255) / 255, b = (color & 255) / 255;
  return .2126 * r + .7152 * g + .0722 * b;
}
