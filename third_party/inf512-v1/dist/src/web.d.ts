export declare function sealGcm(master: Uint8Array, info: string, pt: Uint8Array, o?: {
    salt?: Uint8Array;
    nonce?: Uint8Array;
}): Promise<Uint8Array>;
export declare function openGcm(master: Uint8Array, info: string, env: Uint8Array): Promise<Uint8Array>;
export declare function hmacSha512(key: Uint8Array, data: Uint8Array): Promise<Uint8Array>;
export declare function sha512(d: Uint8Array): Promise<Uint8Array>;
