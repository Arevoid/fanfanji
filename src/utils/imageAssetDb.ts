// Storage implementation lives in core/storage; this shim keeps UI imports
// from adding ui-to-storage dependency edges (see dependency-direction baseline).
export * from "../core/storage/imageAssetDb";
