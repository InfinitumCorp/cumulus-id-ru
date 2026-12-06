export declare const MAGIC: Uint8Array<ArrayBuffer>;
export declare const VERSION = 1;
export declare const ALG_GCM = 1;
export declare const ALG_XTS = 2;
export declare const KDF_HKDF_SHA512 = 1;
export declare const HEADER_LEN = 8;
export declare const SALT_LEN = 32;
export declare const GCM_NONCE_LEN = 12;
export declare const GCM_TAG_LEN = 16;
export declare const XTS_TWEAK_LEN = 16;
export declare const XTS_MIN_LEN = 16;
export declare const MAC_LEN = 64;
export declare const MASTER_LEN = 64;
export declare const FORMAT_ID = "inf512-v1";
export declare function header(alg: number): Uint8Array;
/** info = "inf512-v1|<product>|<purpose>|<id>" */
export declare function infoString(product: string, purpose: string, id: string): string;
export declare class Inf5Error extends Error {
}
export declare function parseHeader(b: Uint8Array): {
    alg: number;
};
