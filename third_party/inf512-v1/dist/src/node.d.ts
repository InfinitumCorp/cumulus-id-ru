export declare function hkdfSha512(ikm: Uint8Array, salt: Uint8Array, info: string, len: number): Uint8Array;
export declare const sha512: (d: Uint8Array) => Uint8Array<ArrayBufferLike>;
export declare const hmacSha512: (k: Uint8Array, d: Uint8Array) => Uint8Array<ArrayBufferLike>;
export declare const randomMaster: () => Uint8Array<ArrayBufferLike>;
export declare function ctEqual(a: Uint8Array, b: Uint8Array): boolean;
export interface TestOverrides {
    salt?: Uint8Array;
    nonce?: Uint8Array;
    tweak?: Uint8Array;
}
export declare function sealGcm(master: Uint8Array, info: string, pt: Uint8Array, o?: TestOverrides): Uint8Array;
export declare function openGcm(master: Uint8Array, info: string, env: Uint8Array): Uint8Array;
export declare function assertXtsHalvesDiffer(k: Uint8Array): void;
/** 16-byte little-endian tweak from a sector/offset number (IEEE 1619 convention). */
export declare function tweakFromSector(sector: bigint): Uint8Array;
export declare function xtsRaw(key: Uint8Array, tweak: Uint8Array, data: Uint8Array, enc: boolean): Uint8Array;
export declare function sealXts(master: Uint8Array, info: string, pt: Uint8Array, tweak: Uint8Array, o?: TestOverrides): Uint8Array;
export declare function openXts(master: Uint8Array, info: string, env: Uint8Array): Uint8Array;
/** Argon2id (RFC 9106) -> 64-byte master via HKDF-SHA-512. Defaults: m=64MiB,t=3,p=1. */
export declare function argon2idMaster(password: Uint8Array, salt: Uint8Array, info: string, p?: {
    memory?: number;
    passes?: number;
    parallelism?: number;
}): Uint8Array;
/** Wrap legacy/plaintext data: returns env if already INF5, else seals plaintext. */
export declare function migrateToGcm(master: Uint8Array, info: string, data: Uint8Array): Uint8Array;
