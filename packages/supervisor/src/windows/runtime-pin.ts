// The pins of the Windows keeper (record 0017, amendment of 2026-12-06): the CPython embeddable
// runtime that runs it, file by file, and the keeper script. They belong to the installed release:
// the platform package `@temrax/keeper-win32-x64` carries the files and never attests itself.
// A runtime update changes these pins in a Temrax release; nothing is updated in place.

/** One file the release pins: its plain name, SHA-256 and size in bytes. */
export interface PinnedFile {
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
}

/** The pinned runtime: the published archive and every file it holds, sorted by name. */
export interface RuntimePin {
  readonly version: string;
  readonly archive: { readonly name: string; readonly url: string; readonly sha256: string };
  readonly files: readonly PinnedFile[];
}

export const KEEPER_RUNTIME: RuntimePin = {
  version: '3.15.2',
  archive: {
    name: 'python-3.15.2-embed-amd64.zip',
    url: 'https://www.python.org/ftp/python/3.15.2/python-3.15.2-embed-amd64.zip',
    sha256: 'd012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62',
  },
  files: [
    {
      name: 'LICENSE.txt',
      sha256: '935cf13e19f8c31b497d20b05d73623431a226b230c3599bc30fa3348979bc68',
      size: 35407,
    },
    {
      name: '_asyncio.pyd',
      sha256: 'fb0768cc8b00cee43638bea2770cae08f2076298ec3db07634818448b6ad67c9',
      size: 78048,
    },
    {
      name: '_bz2.pyd',
      sha256: '2ae45b2ff932dc8a864c862d8150eb3f5b55e60e3e74ec554c4f52c4f1ad81e0',
      size: 86240,
    },
    {
      name: '_ctypes.pyd',
      sha256: '8bb22628ae859877b1cf55381c1a8cf54bb0aa70c56295053bc3303262e21c87',
      size: 144096,
    },
    {
      name: '_decimal.pyd',
      sha256: '93360ba1650bf5f1a673aac22d444ad2d33a039550926f325ad19dafd950e04c',
      size: 326368,
    },
    {
      name: '_elementtree.pyd',
      sha256: '7176037f79c25da745403e0f9db184f0d2046eef84ce976c790ff684a202e610',
      size: 145632,
    },
    {
      name: '_hashlib.pyd',
      sha256: '3cfb95355576805d6362b878d2207e254125887fce12ff8199becab34beb0694',
      size: 72928,
    },
    {
      name: '_lzma.pyd',
      sha256: 'd9033e94387aa70777d23514263d342486899256ffc14478be6bb1e6a0b05683',
      size: 171744,
    },
    {
      name: '_multiprocessing.pyd',
      sha256: 'df1c1a1226a481db6536b6ed697150bc6a34052e4c2cc2ddde59ebda84a68fd6',
      size: 38112,
    },
    {
      name: '_overlapped.pyd',
      sha256: '077d6a9ce8a3d379a06d78ac4be2efcf35006fff6cd5be4cd5f574d83e7a9c01',
      size: 58080,
    },
    {
      name: '_queue.pyd',
      sha256: '00206e5ea1be8b648ca07d1e68ee244a8d0ee1f4126661187dbe3551c68f6e3b',
      size: 36064,
    },
    {
      name: '_remote_debugging.pyd',
      sha256: 'dda2ce527761371a7acaa0fb5f7e96489b782ffc68dd1f582c04ad6bd967def8',
      size: 188640,
    },
    {
      name: '_socket.pyd',
      sha256: 'ba52c110c0cbc429add306acccf86dd2f77c777a9db68df7cddfc4489e91bce7',
      size: 88288,
    },
    {
      name: '_sqlite3.pyd',
      sha256: '851e8bfa65328162ddad2dff9f7c213f8eceb2d90baf179aa472704ec3ca6295',
      size: 132320,
    },
    {
      name: '_ssl.pyd',
      sha256: 'a9c54ec4d115597880e0e44ff26b740328d0388a777dfb613d3aa2eb66b31e49',
      size: 200416,
    },
    {
      name: '_uuid.pyd',
      sha256: 'a3380826957922fae7350f5ea64fface688bf55c79e086823a4b1d50455a9bfa',
      size: 27872,
    },
    {
      name: '_wmi.pyd',
      sha256: '0650bf237b3f556ba844ba372fef6de1b65d618a608014405360aef83f8a4e34',
      size: 39648,
    },
    {
      name: '_zoneinfo.pyd',
      sha256: 'd2e531fb814650d3128779f92e032127e0082258441b255e81dadcc0cda13d33',
      size: 51424,
    },
    {
      name: '_zstd.pyd',
      sha256: 'a977471edf7b6712a9e89ada98b79b1973c79740632f820b67365f242b5e05cc',
      size: 506592,
    },
    {
      name: 'build-details.json',
      sha256: 'bef2eddf94856b2387c40989788e0eb712ecc49daf8aab3f77414afa980c44da',
      size: 954,
    },
    {
      name: 'libcrypto-3.dll',
      sha256: '75495fe0e079ab00d49be740d3c710a0b94e3f74f9648cb7cc9f768fc7f52319',
      size: 6021880,
    },
    {
      name: 'libffi-8.dll',
      sha256: 'eff52743773eb550fcc6ce3efc37c85724502233b6b002a35496d828bd7b280a',
      size: 39696,
    },
    {
      name: 'libssl-3.dll',
      sha256: '8957182a9c385bfd9f3f790921de2ddc614cf91f99edbed4e9e5446a46504e32',
      size: 1308920,
    },
    {
      name: 'libtommath.dll',
      sha256: 'a3a456c80ff33b80e87891ec77f796df350b0739f3354fd0fa33f894fc656ddb',
      size: 95456,
    },
    {
      name: 'pyexpat.pyd',
      sha256: '2970cef7642e14721b4791bf40720d25f5c9fb8df4d78c725bd859391d6dec51',
      size: 215264,
    },
    {
      name: 'python.cat',
      sha256: '00a0016709d6fa1cf7bdbc1907f5e61fdb8f729598990fb1bf32a075162b6dd1',
      size: 641208,
    },
    {
      name: 'python.exe',
      sha256: 'd4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd',
      size: 105696,
    },
    {
      name: 'python3.dll',
      sha256: 'e394c32bb9e2f0d813f4ed5b858ba717e54e3e6547cd36a8d8aaee66b9ca347f',
      size: 76512,
    },
    {
      name: 'python315._pth',
      sha256: 'c7f3432f90e8f04c78ff2cef76cf51e50a13ed922f0bcc63fa34aa4decc5770c',
      size: 80,
    },
    {
      name: 'python315.dll',
      sha256: '9862572fd449f32a62c1eaec2c6750a9c9fa512f4c9c2ea0e66776cf9212b7c2',
      size: 7910624,
    },
    {
      name: 'python315.zip',
      sha256: 'bef5e02e39d29c34a37f7dbeec07419948385ce302db932bf3c109f69ab1a184',
      size: 4739962,
    },
    {
      name: 'python3t.dll',
      sha256: 'c4c1db006228553e4b728b7856b74a007384e608c7b07e6ae8e0d8251d077e5b',
      size: 76512,
    },
    {
      name: 'pythonw.exe',
      sha256: 'eec71feb5d41f43b707a1736e8c3a510bd667bc5e1062de924cc24a7713eace0',
      size: 104160,
    },
    {
      name: 'select.pyd',
      sha256: 'd39e00967809d2d2cf8aea78f6fd39923cfb4ad426ccd19bbfe7163020dafffe',
      size: 32992,
    },
    {
      name: 'sqlite3.dll',
      sha256: '73530e8f4555605d716352ee98fe0ce205a09e5eec57e7e6360d4c915efcacd8',
      size: 1683680,
    },
    {
      name: 'unicodedata.pyd',
      sha256: 'ba69f643918cc520331c6a13d489d642131be23dd649d05e0cd1068fae92e76d',
      size: 753376,
    },
    {
      name: 'vcruntime140.dll',
      sha256: 'd1f4225df2cd877dbf130d5668a021dce3f94118455ff5ec952061c30afc9ce7',
      size: 178616,
    },
    {
      name: 'vcruntime140_1.dll',
      sha256: 'a7146c08f89fe5b04541ab507cdb59ff7b44534d4ba3c668a426c6450a03434e',
      size: 50112,
    },
    {
      name: 'winsound.pyd',
      sha256: '7db6013f33689d7f56e218073fc6af7a3c1548b2089915b6ef558722826eec8b',
      size: 32480,
    },
  ],
};

/** The keeper script, as the platform package carries it beside the runtime. */
export const KEEPER_SCRIPT: PinnedFile = {
  name: 'keeper.py',
  sha256: '9836f9e5faf33989f627fb523ab34f7452cd4c2cac1eef4708f1c967553b09aa',
  size: 23848,
};
