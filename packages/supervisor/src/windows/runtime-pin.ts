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

/** The pinned runtime: the published archive and every file shipped, sorted by name. */
export interface RuntimePin {
  readonly version: string;
  readonly archive: { readonly name: string; readonly url: string; readonly sha256: string };
  /** Unused entries that must exist in the signed distribution but stay out of the package. */
  readonly omitted?: readonly string[];
  readonly files: readonly PinnedFile[];
}

export const KEEPER_RUNTIME: RuntimePin = {
  version: '3.15.3',
  archive: {
    name: 'python-3.15.3-embed-amd64.zip',
    url: 'https://www.python.org/ftp/python/3.15.3/python-3.15.3-embed-amd64.zip',
    sha256: '7a81e95e5d28752c0a22b3eb6511738ce22749c78d58785bcd41678477b1be50',
  },
  omitted: [
    '_hashlib.pyd',
    '_sqlite3.pyd',
    '_ssl.pyd',
    'libcrypto-3.dll',
    'libssl-3.dll',
    'sqlite3.dll',
  ],
  files: [
    {
      name: 'LICENSE.txt',
      sha256: '935cf13e19f8c31b497d20b05d73623431a226b230c3599bc30fa3348979bc68',
      size: 35407,
    },
    {
      name: '_asyncio.pyd',
      sha256: 'c2ca9d043c5c278e77fd3554c0e4523704b36727a296efa9e9ec1a753c32e5b1',
      size: 79584,
    },
    {
      name: '_bz2.pyd',
      sha256: '738184ad0872066e38ef549600b1f49459f38e6b9b4af564312ca3cc150cd3bd',
      size: 86240,
    },
    {
      name: '_ctypes.pyd',
      sha256: '6262ce6ec412f061dbd832d60f8e50108a62a781270b8dc32d99ce1ea9943ead',
      size: 144608,
    },
    {
      name: '_decimal.pyd',
      sha256: '925c12b304e2ace8bbcb4c2b6a11dc4b9278923d06318333d9be4e61f3177815',
      size: 325856,
    },
    {
      name: '_elementtree.pyd',
      sha256: '09a26609ec66a1115dbc09f534b8bda893fe82e1cb4308c4270fd75ad0f1b77c',
      size: 152800,
    },
    {
      name: '_lzma.pyd',
      sha256: 'efad2ef0f3497e6a19936d5fd035c0977f18af0631a93a1c62c0675c0f8d93d7',
      size: 171232,
    },
    {
      name: '_multiprocessing.pyd',
      sha256: '3f99b330a1baecb921e174c07aaffc448fd3c9b30d6e47dbd28f74524528866a',
      size: 37600,
    },
    {
      name: '_overlapped.pyd',
      sha256: 'c2fa6278d8b6014e247639ab17498a38d8e2032dc46eb4ddb700d0f798e36b98',
      size: 58080,
    },
    {
      name: '_queue.pyd',
      sha256: 'dfa0e01949d00e68d254fd7ac7c56c120ffd6a6bd5f6cdf90c492536d7530212',
      size: 36064,
    },
    {
      name: '_remote_debugging.pyd',
      sha256: '299606fd39406dfc5741e774adca9b99ddda8dd7602c5d331e48005a4ab62fd1',
      size: 191712,
    },
    {
      name: '_socket.pyd',
      sha256: '09d85f9530fa065769ed2b3727a24ce2e1730ffc36edc9c34b5dce992ea5c12e',
      size: 89312,
    },
    {
      name: '_uuid.pyd',
      sha256: '5465c1a14d2e9bbbf678a3684f339cfc68c3748dfa6935e64e1e9c7983d8e1de',
      size: 27872,
    },
    {
      name: '_wmi.pyd',
      sha256: '8faef6a352e451dc680c4ca7b38897543e6681a058a7af8b1530edb8926165c5',
      size: 40160,
    },
    {
      name: '_zoneinfo.pyd',
      sha256: '0e75ec768254520242a12c75ef0c19a15f3d2237cf0d8ac1aef28297a0e78f4b',
      size: 51936,
    },
    {
      name: '_zstd.pyd',
      sha256: '6dd0be3d0b17fe0433207884f5380a8431ce1ca0918b67943d48a65dac7261a1',
      size: 510688,
    },
    {
      name: 'build-details.json',
      sha256: '59012fe5076485de134ab17e26639e5dba5e1a975203d5dfa77a9a1d51b05602',
      size: 954,
    },
    {
      name: 'libffi-8.dll',
      sha256: 'eff52743773eb550fcc6ce3efc37c85724502233b6b002a35496d828bd7b280a',
      size: 39696,
    },
    {
      name: 'libtommath.dll',
      sha256: 'c8174f43ffdc0c91e78b6a8673628868ad0ba0898f4e76e8ac41db0d2509950e',
      size: 95456,
    },
    {
      name: 'pyexpat.pyd',
      sha256: '1ff75f11b2b81c0c4c8df05a14de21d4edc3ce5da25a96fc646f73fd02e43949',
      size: 228064,
    },
    {
      name: 'python.cat',
      sha256: '72ca3e97418912763cb7a78c233818ab6ae26dbeaf0765d82154f1c40bb394d8',
      size: 648161,
    },
    {
      name: 'python.exe',
      sha256: '095bd96a1ed7aa196be8dfd6cee4d72b947e833c3688ae48a263dafd95aac88b',
      size: 105696,
    },
    {
      name: 'python3.dll',
      sha256: 'ef21406ae119dc3515d67d59999e068c52bdf3bfc22105466ffd0b80d0cd8cbe',
      size: 76512,
    },
    {
      name: 'python315._pth',
      sha256: 'c7f3432f90e8f04c78ff2cef76cf51e50a13ed922f0bcc63fa34aa4decc5770c',
      size: 80,
    },
    {
      name: 'python315.dll',
      sha256: '5990517d05a764d579667a78f7d140450b924315a2776861f2853e8b618b414d',
      size: 7839456,
    },
    {
      name: 'python315.zip',
      sha256: 'e9b5f0a2956b80047bf658b3048b1907f12ccbeb94321a3851c97d0ede80cc73',
      size: 4750651,
    },
    {
      name: 'python3t.dll',
      sha256: '62161ff98268788523a2cd5cb94b647d0d0cd2ad867f9320a7972f4318164007',
      size: 76512,
    },
    {
      name: 'pythonw.exe',
      sha256: 'dff6170e7140e502d2858d4adb06c07b42458093feae1372514ab2cf397c3697',
      size: 104160,
    },
    {
      name: 'select.pyd',
      sha256: '6aa944f87aef99f4d18f8cb08d500cfd3fea47024154170dcf738aea002e0a74',
      size: 32992,
    },
    {
      name: 'unicodedata.pyd',
      sha256: 'e1345238a5b416e81a316d823b3c6d464acbdcfc02fcda169278b3996fa6fcbc',
      size: 753888,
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
      sha256: '03ba267202cd39eddcb2c5ac63f8c5b6c0aa0ad392394f43b3d49dc49405d54d',
      size: 32480,
    },
  ],
};

/** The keeper script, as the platform package carries it beside the runtime. */
export const KEEPER_SCRIPT: PinnedFile = {
  name: 'keeper.py',
  sha256: 'f0b9a53e82a4f7eab21f7af73dea9185ce3adf8d88d695d75d2448389ac14963',
  size: 26251,
};

// Only recovery uses these exact folder and manifest pairs. New jobs use the pins above.
export const EARLIER_KEEPERS = [
  {
    // Through 1.0.0, the 3.15.2 runtime also shipped the six files omitted since 1.1.0.
    folder: '1fe429b93c7444f828b0cd72e01c9a54c46845b767c001aa27c96f091c8fe4c7',
    digest: '1e4c3f2761c302b56b910b4bcd0cfe3c66b922638cac7e983744ed9003dbfad2',
    extra: KEEPER_RUNTIME.omitted ?? [],
  },
  {
    // 1.1.0 used the same 3.15.3 runtime with the previous keeper script.
    folder: '7c44669b0a5531e35ec9398832586675c6c201b09db4cbdeadf2685a752ddebc',
    digest: '18edf213322b1bbff64588c091993094911e5528bb48a231a6a6e812c2614661',
    extra: [],
  },
] as const;
