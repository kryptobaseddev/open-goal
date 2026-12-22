/** The message of a thrown value: an Error's message, or anything else as a string. */
export const why = (error: unknown): string => (error instanceof Error ? error.message : String(error))
