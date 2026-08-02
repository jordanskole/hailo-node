/**
 * GenAI RPC action IDs — mirrors HailoGenAIActionID from serializer.hpp.
 *
 * These are positional: the server dispatches on the raw integer, so inserting
 * an action upstream renumbers everything after it. HailoRT 5.3.0 added
 * LLM__ACQUIRE_KV_CACHE at 0, shifting every other action by one — which is why
 * this file is tied to a specific HailoRT version.
 */
export enum HailoGenAIActionID {
  LLM__ACQUIRE_KV_CACHE = 0,
  LLM__CREATE = 1,
  LLM__GET_GENERATOR_PARAMS = 2,
  LLM__GENERATOR_CREATE = 3,
  LLM__GENERATOR_WRITE = 4,
  LLM__GENERATOR_GENERATE = 5,
  LLM__GENERATOR_READ = 6,
  LLM__GENERATOR_ABORT = 7,
  LLM__GENERATOR_RELEASE = 8,
  LLM__TOKENIZE = 9,
  LLM_CLEAR_CONTEXT = 10,
  LLM__GET_CONTEXT = 11,
  LLM__SET_CONTEXT = 12,
  LLM__SET_END_OF_GENERATION_SEQUENCE = 13,
  LLM__GET_END_OF_GENERATION_SEQUENCE = 14,
  LLM__SET_STOP_TOKENS = 15,
  LLM__GET_STOP_TOKENS = 16,
  LLM__GET_CONTEXT_USAGE_SIZE = 17,
  LLM__GET_MAX_CONTEXT_CAPACITY = 18,
  LLM_RELEASE = 19,
  VLM__CREATE = 20,
  VLM__GENERATOR_GENERATE = 21,
  GENAI__CHECK_HEF_EXISTS = 22,
  SPEECH2TEXT__CREATE = 23,
  SPEECH2TEXT__GENERATE = 24,
  SPEECH2TEXT__RELEASE = 25,
  SPEECH2TEXT__TOKENIZE = 26,
}

/** Size of the GenAI RPC header (just action_id as uint32 LE) */
export const GENAI_HEADER_SIZE = 4;

/** Size of the length prefix sent before each payload (uint64 LE / size_t on 64-bit) */
export const LENGTH_PREFIX_SIZE = 8;

/**
 * Pack a GenAI payload: [4-byte action_id LE][protobuf bytes]
 */
export function packPayload(actionId: number, protobufBytes: Uint8Array): Buffer {
  const buf = Buffer.alloc(GENAI_HEADER_SIZE + protobufBytes.length);
  buf.writeUInt32LE(actionId, 0);
  buf.set(protobufBytes, GENAI_HEADER_SIZE);
  return buf;
}

/**
 * Unpack a GenAI payload into action_id and protobuf body.
 */
export function unpackPayload(buf: Buffer): { actionId: number; body: Buffer } {
  const actionId = buf.readUInt32LE(0);
  const body = buf.subarray(GENAI_HEADER_SIZE);
  return { actionId, body };
}

/**
 * Pack a length prefix (uint64 LE) for the SessionWrapper framing.
 */
export function packLengthPrefix(size: number): Buffer {
  const buf = Buffer.alloc(LENGTH_PREFIX_SIZE);
  buf.writeBigUInt64LE(BigInt(size), 0);
  return buf;
}

/**
 * Read a length prefix (uint64 LE) from a buffer.
 */
export function readLengthPrefix(buf: Buffer): number {
  return Number(buf.readBigUInt64LE(0));
}
