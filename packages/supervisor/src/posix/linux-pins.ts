// SHA-256 of the stripped static executables built by scripts/linux-keeper.ts.
// A toolchain or source change needs both targets rebuilt and checked before shipping.
export const linuxKeepers = {
  x64: '20c0d8ed0f185822808145de70744da13a60e1cf259733c77f575a208f5c2d82',
  arm64: '22924fdbb1a7712098e13d841c190e6bd0acfad8052482c61b625c0f35fe163d',
} as const;
