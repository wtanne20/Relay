import type { GpuFit } from './types';

/** "262k" for 262144 tokens. */
function tokens(n: number): string {
  return n >= 1024 ? `${Math.round(n / 1024)}k` : String(n);
}

/**
 * Tells the person the model is partly running from system memory, why
 * replies are slower, and how to make it fit.
 */
export function gpuFitNotice(fit: GpuFit): string {
  const fix = fit.fits_at_context
    ? `Lower Context length to ${tokens(fit.fits_at_context)} or less in Settings to fit it all, or use a smaller version of the model.`
    : 'Use a smaller version of the model to fit it all.';
  return `This model doesn’t fully fit on your GPU at ${tokens(fit.context_size)} context, so part of it runs from system memory and replies are slower. ${fix}`;
}
