// The part of Node's built-in foreign function interface (`node:ffi`, Node 26.1 and later) that
// this proof uses. The pinned `@types/node` line describes Node 24, which has no such module.
declare module 'node:ffi' {
  type WideType = 'int64' | 'uint64' | 'i64' | 'u64' | 'pointer' | 'ptr';
  interface Signature {
    readonly return?: string;
    readonly arguments?: readonly string[];
  }
  type ReturnOf<S> = S extends { readonly return: infer R }
    ? R extends 'void'
      ? void
      : R extends WideType
        ? bigint
        : number
    : void;
  type NativeArgument = number | bigint | ArrayBufferView | ArrayBuffer | null;
  interface DynamicLibrary {
    close(): void;
  }
  export function dlopen<const T extends Record<string, Signature>>(
    path: string,
    definitions: T,
  ): {
    lib: DynamicLibrary;
    functions: { [K in keyof T]: (...args: NativeArgument[]) => ReturnOf<T[K]> };
  };
  export function getRawPointer(source: ArrayBufferView | ArrayBuffer): bigint;
}
