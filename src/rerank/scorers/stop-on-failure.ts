/**
 * Runs a fan-out under its own signal and aborts it when the fan-out fails,
 * so work not yet started stops whoever the caller is. `rerank` aborts a
 * failed scorer's signal too, but a scorer used directly, or wrapped by one
 * that falls back, has nobody else to do it.
 */
export async function stopOnFailure<T>(
  signal: AbortSignal,
  fanOut: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const own = new AbortController();
  try {
    return await fanOut(AbortSignal.any([signal, own.signal]));
  } catch (error) {
    own.abort(error);
    throw error;
  }
}
