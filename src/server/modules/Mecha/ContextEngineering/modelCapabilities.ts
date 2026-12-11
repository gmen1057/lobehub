import type { ServerModelCapabilities } from './types';

export async function getModelCapabilities(): Promise<ServerModelCapabilities> {
  const { LOBE_DEFAULT_MODEL_LIST } = await import('model-bank');
  const abilities = (model: string, provider: string) =>
    LOBE_DEFAULT_MODEL_LIST.find((item) => item.id === model && item.providerId === provider)
      ?.abilities;

  return {
    isCanUseFC: (model, provider) => abilities(model, provider)?.functionCall ?? true,
    isCanUseVideo: (model, provider) => abilities(model, provider)?.video ?? false,
    isCanUseVision: (model, provider) => abilities(model, provider)?.vision ?? true,
  };
}
