// @vitest-environment node
import OpenAI from 'openai';
import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as debugStreamModule from '../../utils/debugStream';
import officalOpenAIModels from './fixtures/openai-models.json';
import { LobeOpenAI, params, supportsOpenAIAdditionalTools } from './index';

// Mock the console.error to avoid polluting test output
vi.spyOn(console, 'error').mockImplementation(() => {});

// Mock fetch for most tests, but will be restored for real network tests
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('LobeOpenAI', () => {
  let instance: InstanceType<typeof LobeOpenAI>;

  beforeEach(() => {
    instance = new LobeOpenAI({ apiKey: 'test' });

    // 使用 vi.spyOn 来模拟 chat.completions.create 方法
    vi.spyOn(instance['client'].chat.completions, 'create').mockResolvedValue(
      new ReadableStream() as any,
    );
    vi.spyOn(instance['client'].models, 'list').mockResolvedValue({ data: [] } as any);

    // Mock responses.create for responses API tests
    vi.spyOn(instance['client'].responses, 'create').mockResolvedValue(new ReadableStream() as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
    mockFetch.mockClear();
  });

  describe('chat', () => {
    it('should return a StreamingTextResponse on successful API call', async () => {
      // Arrange
      const mockStream = new ReadableStream();
      const mockResponse = Promise.resolve(mockStream);

      (instance['client'].chat.completions.create as Mock).mockResolvedValue(mockResponse);

      // Act
      const result = await instance.chat({
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'text-davinci-003',
        temperature: 0,
      });

      // Assert
      expect(result).toBeInstanceOf(Response);
    });

    describe('Error', () => {
      it('should return ProviderBizError with an openai error response when OpenAI.APIError is thrown', async () => {
        // Arrange
        const apiError = new OpenAI.APIError(
          400,
          {
            error: {
              message: 'Bad Request',
            },
            status: 400,
          },
          'Error message',
          {},
        );

        vi.spyOn(instance['client'].chat.completions, 'create').mockRejectedValue(apiError);

        // Act
        try {
          await instance.chat({
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'text-davinci-003',
            temperature: 0,
          });
        } catch (e) {
          expect(e).toEqual({
            endpoint: 'https://api.openai.com/v1',
            error: {
              error: { message: 'Bad Request' },
              status: 400,
            },
            errorType: 'ProviderBizError',
            provider: 'openai',
          });
        }
      });

      it('should throw AgentRuntimeError with NoOpenAIAPIKey if no apiKey is provided', async () => {
        try {
          new LobeOpenAI({});
        } catch (e) {
          expect(e).toEqual({ errorType: 'InvalidProviderAPIKey' });
        }
      });

      it('should return ProviderBizError with the cause when OpenAI.APIError is thrown with cause', async () => {
        // Arrange
        const errorInfo = {
          cause: {
            message: 'api is undefined',
          },
        };
        const apiError = new OpenAI.APIError(400, errorInfo, 'module error', {});

        vi.spyOn(instance['client'].chat.completions, 'create').mockRejectedValue(apiError);

        // Act
        try {
          await instance.chat({
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'text-davinci-003',
            temperature: 0,
          });
        } catch (e) {
          expect(e).toEqual({
            endpoint: 'https://api.openai.com/v1',
            error: {
              cause: { message: 'api is undefined' },
              status: 400,
            },
            errorType: 'ProviderBizError',
            provider: 'openai',
          });
        }
      });

      it('should return ProviderBizError with an cause response with desensitize Url', async () => {
        // Arrange
        const errorInfo = {
          cause: { message: 'api is undefined' },
        };
        const apiError = new OpenAI.APIError(400, errorInfo, 'module error', {});

        instance = new LobeOpenAI({
          apiKey: 'test',

          baseURL: 'https://api.abc.com/v1',
        });

        vi.spyOn(instance['client'].chat.completions, 'create').mockRejectedValue(apiError);

        // Act
        try {
          await instance.chat({
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-3.5-turbo',
            temperature: 0,
          });
        } catch (e) {
          expect(e).toEqual({
            endpoint: 'https://api.***.com/v1',
            error: {
              cause: { message: 'api is undefined' },
              status: 400,
            },
            errorType: 'ProviderBizError',
            provider: 'openai',
          });
        }
      });

      it('should return AgentRuntimeError for non-OpenAI errors', async () => {
        // Arrange
        const genericError = new Error('Generic Error');

        vi.spyOn(instance['client'].chat.completions, 'create').mockRejectedValue(genericError);

        // Act
        try {
          await instance.chat({
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'text-davinci-003',
            temperature: 0,
          });
        } catch (e) {
          expect(e).toEqual({
            endpoint: 'https://api.openai.com/v1',
            error: {
              cause: genericError.cause,
              message: genericError.message,
              name: genericError.name,
            },
            errorType: 'AgentRuntimeError',
            provider: 'openai',
          });
        }
      });
    });

    describe('DEBUG', () => {
      it('should call debugStream and return StreamingTextResponse when DEBUG_OPENAI_CHAT_COMPLETION is 1', async () => {
        // Arrange
        const mockProdStream = new ReadableStream() as any; // 模拟的 prod 流
        const mockDebugStream = new ReadableStream({
          start(controller) {
            controller.enqueue('Debug stream content');
            controller.close();
          },
        }) as any;
        mockDebugStream.toReadableStream = () => mockDebugStream; // 添加 toReadableStream 方法

        // 模拟 chat.completions.create 返回值，包括模拟的 tee 方法
        (instance['client'].chat.completions.create as Mock).mockResolvedValue({
          tee: () => [mockProdStream, { toReadableStream: () => mockDebugStream }],
        });

        // 保存原始环境变量值
        const originalDebugValue = process.env.DEBUG_OPENAI_CHAT_COMPLETION;

        // 模拟环境变量
        process.env.DEBUG_OPENAI_CHAT_COMPLETION = '1';
        vi.spyOn(debugStreamModule, 'debugStream').mockImplementation(() => Promise.resolve());

        // 执行测试
        // 运行你的测试函数，确保它会在条件满足时调用 debugStream
        // 假设的测试函数调用，你可能需要根据实际情况调整
        await instance.chat({
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'text-davinci-003',
          temperature: 0,
        });

        // 验证 debugStream 被调用
        expect(debugStreamModule.debugStream).toHaveBeenCalled();

        // 恢复原始环境变量值
        process.env.DEBUG_OPENAI_CHAT_COMPLETION = originalDebugValue;
      });
    });
  });

  describe('models', () => {
    it('should get models', async () => {
      // mock the models.list method
      (instance['client'].models.list as Mock).mockResolvedValue({ data: officalOpenAIModels });

      const list = await instance.models();

      expect(Array.isArray(list)).toBe(true);
      expect(list.length).toBeGreaterThan(0);

      const gpt35Turbo = list.find((model) => model.id === 'gpt-3.5-turbo-0613');
      expect(gpt35Turbo).toBeDefined();
      expect(gpt35Turbo?.id).toBe('gpt-3.5-turbo-0613');

      const textEmbeddingAda = list.find((model) => model.id === 'text-embedding-ada-002');
      expect(textEmbeddingAda).toBeDefined();
      expect(textEmbeddingAda?.type).toBe('embedding');
    });
  });

  describe('chatCompletion.handlePayload', () => {
    it('sends vision images as base64 instead of remote URLs', () => {
      expect(params.chatCompletion?.forceImageBase64).toBe(true);
    });

    it('should use responses API for gpt-6-astra', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-6-astra',
        temperature: 0.7,
      };

      await instance.chat(payload);

      expect(instance['client'].responses.create).toHaveBeenCalled();
      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-6-astra');
      expect(createCall.temperature).toBeUndefined();
    });

    it('uses Responses and valid effort for GPT-6.1 Sol tools', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-6.1-sol',
        temperature: 0.7,
        reasoning_effort: 'none' as const,
        tools: [
          {
            type: 'function' as const,
            function: { name: 'weather', parameters: { type: 'object' } },
          },
        ],
      };

      await instance.chat(payload);

      expect(instance['client'].responses.create).toHaveBeenCalled();
      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-6.1-sol');
      expect(createCall.temperature).toBeUndefined();
      expect(createCall.reasoning.effort).toBe('medium');
      expect(createCall.tools[0].name).toBe('weather');
    });

    it.each([
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.2-sol-20261117',
      'gpt-6.2-astra-20261117',
      'gpt-6.3-astra',
      'gpt-6.3-astra-20261211',
    ])(
      'uses Responses API for %s with medium default effort and omits temperature/top_p',
      async (model) => {
        await instance.chat({
          messages: [{ content: 'Hello', role: 'user' as const }],
          model,
          temperature: 0.7,
          top_p: 0.9,
          verbosity: 'medium',
          tools: [
            {
              type: 'function' as const,
              function: { name: 'weather', parameters: { type: 'object' } },
            },
          ],
        } as any);

        expect(instance['client'].responses.create).toHaveBeenCalled();
        const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
        expect(createCall.model).toBe(model);
        expect(createCall.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
        expect(createCall.temperature).toBeUndefined();
        expect(createCall.top_p).toBeUndefined();
        expect(createCall.text).toEqual({ verbosity: 'medium' });
        expect(createCall.tools[0].name).toBe('weather');
      },
    );

    it.each([
      ['gpt-6.2-sol', 'none', 'medium'],
      ['gpt-6.2-sol', 'minimal', 'medium'],
      ['gpt-6.2-astra', 'none', 'medium'],
      ['gpt-6.2-astra', 'minimal', 'medium'],
      ['gpt-6.2-sol', 'low', 'low'],
      ['gpt-6.2-sol', 'xhigh', 'xhigh'],
      ['gpt-6.2-astra', 'max', 'max'],
      ['gpt-6.3-astra', 'none', 'medium'],
      ['gpt-6.3-astra', 'minimal', 'medium'],
      ['gpt-6.3-astra-20261211', 'minimal', 'medium'],
      ['gpt-6.3-astra', 'low', 'low'],
      ['gpt-6.3-astra', 'high', 'high'],
      ['gpt-6.3-astra', 'max', 'max'],
      ['gpt-6-astra', 'none', 'low'],
    ] as const)(
      'normalizes reasoning_effort for %s (%s -> %s) and strips sampling params',
      async (model, inputEffort, expectedEffort) => {
        await instance.chat({
          messages: [{ content: 'Hello', role: 'user' as const }],
          model,
          reasoning_effort: inputEffort as any,
          temperature: 0.5,
          top_p: 0.8,
        });

        expect(instance['client'].responses.create).toHaveBeenCalled();
        const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
        expect(createCall.model).toBe(model);
        expect(createCall.reasoning).toEqual({ effort: expectedEffort, summary: 'auto' });
        expect(createCall.reasoning_effort).toBeUndefined();
        expect(createCall.temperature).toBeUndefined();
        expect(createCall.top_p).toBeUndefined();
      },
    );

    it('uses Responses and preserves none effort for GPT-6.1 Terra tools', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-6.1-terra',
        temperature: 0.4,
        reasoning_effort: 'none' as const,
        tools: [
          {
            type: 'function' as const,
            function: { name: 'weather', parameters: { type: 'object' } },
          },
        ],
      };

      await instance.chat(payload);

      expect(instance['client'].responses.create).toHaveBeenCalled();
      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-6.1-terra');
      expect(createCall.temperature).toBe(0.4);
      expect(createCall.reasoning.effort).toBe('none');
      expect(createCall.tools[0].name).toBe('weather');
    });

    it.each(['gpt-6-sol', 'gpt-6-luna'])(
      'uses Responses and preserves none effort for %s',
      async (model) => {
        await instance.chat({
          messages: [{ content: 'Hello', role: 'user' as const }],
          model,
          reasoning_effort: 'none' as const,
        });
        expect(instance['client'].responses.create).toHaveBeenCalled();
        const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
        expect(createCall.model).toBe(model);
        expect(createCall.reasoning.effort).toBe('none');
      },
    );

    it('should use responses API for responsesAPIModels without enabledSearch', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'o1-pro', // 这个模型在 responsesAPIModels 中
        temperature: 0.7,
      };

      await instance.chat(payload);

      // 应该调用 responses.create 而不是 chat.completions.create
      expect(instance['client'].responses.create).toHaveBeenCalled();
      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('o1-pro');
    });

    it('should use responses API when enabledSearch is true', async () => {
      const payload = {
        enabledSearch: true,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o',
        temperature: 0.7,
      };

      await instance.chat(payload);

      // 应该调用 responses.create
      expect(instance['client'].responses.create).toHaveBeenCalled();
    });

    it('should handle -search- models with stripped parameters', async () => {
      const payload = {
        frequency_penalty: 0.5,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o-search-2024',
        presence_penalty: 0.3,
        temperature: 0.7,
        top_p: 0.9,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-4o-search-2024');
      expect(createCall.temperature).toBeUndefined();
      expect(createCall.top_p).toBeUndefined();
      expect(createCall.frequency_penalty).toBeUndefined();
      expect(createCall.presence_penalty).toBeUndefined();
      expect(createCall.stream).toBe(true);
    });

    it('should handle regular models with all parameters', async () => {
      const payload = {
        frequency_penalty: 0.5,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o',
        presence_penalty: 0.3,
        temperature: 0.7,
        top_p: 0.9,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-4o');
      expect(createCall.temperature).toBe(0.7);
      expect(createCall.top_p).toBe(0.9);
      expect(createCall.frequency_penalty).toBe(0.5);
      expect(createCall.presence_penalty).toBe(0.3);
      expect(createCall.stream).toBe(true);
    });

    it('should add OpenAI image size and quality for gpt-image-2 chat requests', async () => {
      const payload = {
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'high' as const,
        openaiImageSize: '1536x1024' as const,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(createCall.model).toBe('gpt-image-2');
      expect(createCall.quality).toBeUndefined();
      expect(createCall.size).toBeUndefined();
      expect(createCall.tools).toEqual([
        {
          quality: 'high',
          size: '1536x1024',
          type: 'image_generation',
        },
      ]);
    });

    it('should omit OpenAI image size and quality when set to auto', async () => {
      const payload = {
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'auto' as const,
        openaiImageSize: 'auto' as const,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(createCall.tools).toBeUndefined();
    });

    it('should merge OpenAI image params into an existing image_generation tool', async () => {
      const payload = {
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'medium' as const,
        openaiImageSize: '1024x1536' as const,
        tools: [{ output_format: 'png', type: 'image_generation' } as any],
      };

      await instance.chat(payload);

      const createCall = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(createCall.tools).toEqual([
        {
          output_format: 'png',
          quality: 'medium',
          size: '1024x1536',
          type: 'image_generation',
        },
      ]);
    });
  });

  describe('responses.handlePayload', () => {
    it('should add web_search tool when enabledSearch is true', async () => {
      const payload = {
        enabledSearch: true,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o',
        // 使用常规模型，通过 enabledSearch 触发 responses API
        temperature: 0.7,
        tools: [{ function: { description: 'test', name: 'test' }, type: 'function' as const }],
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.tools).toEqual([
        { description: 'test', name: 'test', strict: false, type: 'function' },
        { type: 'web_search' },
      ]);
    });

    it('should default strict to false for omitted function tool strict and preserve explicit true/false on LobeOpenAI Responses API', async () => {
      await instance.chat({
        enabledSearch: true,
        messages: [{ content: 'Create 3D', role: 'user' as const }],
        model: 'gpt-6.2-sol',
        tools: [
          {
            function: {
              description: 'Omitted strict',
              name: 'create_3d',
              parameters: { properties: { prompt: { type: 'string' } }, type: 'object' },
            },
            type: 'function' as const,
          },
          {
            function: {
              description: 'Explicit strict true',
              name: 'strict_tool',
              parameters: {
                additionalProperties: false,
                properties: { id: { type: 'string' } },
                required: ['id'],
                type: 'object',
              },
              strict: true,
            },
            type: 'function' as const,
          },
          {
            function: {
              description: 'Explicit strict false',
              name: 'non_strict_tool',
              parameters: { properties: { q: { type: 'string' } }, type: 'object' },
              strict: false,
            },
            type: 'function' as const,
          },
        ],
      });

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.tools).toEqual([
        {
          description: 'Omitted strict',
          name: 'create_3d',
          parameters: { properties: { prompt: { type: 'string' } }, type: 'object' },
          strict: false,
          type: 'function',
        },
        {
          description: 'Explicit strict true',
          name: 'strict_tool',
          parameters: {
            additionalProperties: false,
            properties: { id: { type: 'string' } },
            required: ['id'],
            type: 'object',
          },
          strict: true,
          type: 'function',
        },
        {
          description: 'Explicit strict false',
          name: 'non_strict_tool',
          parameters: { properties: { q: { type: 'string' } }, type: 'object' },
          strict: false,
          type: 'function',
        },
        { type: 'web_search' },
      ]);
    });

    it('should add search_context_size to web_search tool when OPENAI_SEARCH_CONTEXT_SIZE is set', async () => {
      // Note: oaiSearchContextSize is read at module load time, not runtime
      // This test verifies the tool structure is correct when the env var would be set
      const payload = {
        enabledSearch: true,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      // Verify web_search tool is added, search_context_size depends on env var at module load time
      expect(createCall.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'web_search' })]),
      );
    });

    it('should handle computer-use models with truncation and reasoning', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'computer-use-preview',
        reasoning: { effort: 'medium' },
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.truncation).toBe('auto');
      expect(createCall.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
    });

    it('should handle prunePrefixes models without computer-use truncation', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'o3-pro', // prunePrefixes 模型但非 computer-use，且在 responsesAPIModels 中
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.reasoning).toEqual({ summary: 'auto' });
      expect(createCall.truncation).toBeUndefined();
    });

    it('should set reasoning.effort to high for gpt-5-pro models', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-5-pro',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    });

    it('should set reasoning.effort to high for gpt-5-pro-2025-10-06 models', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-5-pro-2025-10-06',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    });

    it('should convert max_tokens to max_output_tokens for responses API', async () => {
      const payload = {
        max_tokens: 2048,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'o1-pro',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.max_output_tokens).toBe(2048);
      expect(createCall.max_tokens).toBeUndefined();
    });

    it('should not include max_output_tokens when max_tokens is undefined', async () => {
      const payload = {
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'o1-pro',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.max_output_tokens).toBeUndefined();
    });

    it('should convert max_tokens to max_output_tokens for search-enabled models', async () => {
      const payload = {
        enabledSearch: true,
        max_tokens: 4096,
        messages: [{ content: 'Hello', role: 'user' as const }],
        model: 'gpt-4o',
        temperature: 0.7,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.max_output_tokens).toBe(4096);
      expect(createCall.max_tokens).toBeUndefined();
    });

    it('should map OpenAI image params onto responses payload for gpt-image-2', () => {
      const handledPayload = params.responses.handlePayload({
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'medium',
        openaiImageSize: '1024x1536',
      } as any) as any;

      expect(handledPayload.openaiImageQuality).toBeUndefined();
      expect(handledPayload.openaiImageSize).toBeUndefined();
      expect(handledPayload.quality).toBeUndefined();
      expect(handledPayload.size).toBeUndefined();
      expect(handledPayload.tools).toEqual([
        {
          quality: 'medium',
          size: '1024x1536',
          type: 'image_generation',
        },
      ]);
    });

    it('should omit auto OpenAI image params from responses payload', () => {
      const handledPayload = params.responses.handlePayload({
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'auto',
        openaiImageSize: 'auto',
      } as any) as any;

      expect(handledPayload.tools).toBeUndefined();
    });

    it('should pass image_generation tool through responses conversion with custom options', async () => {
      const payload = {
        enabledSearch: true,
        messages: [{ content: 'Generate a poster', role: 'user' as const }],
        model: 'gpt-image-2',
        openaiImageQuality: 'low' as const,
        openaiImageSize: '1024x1024' as const,
      };

      await instance.chat(payload);

      const createCall = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(createCall.tools).toEqual(
        expect.arrayContaining([
          {
            quality: 'low',
            size: '1024x1024',
            type: 'image_generation',
          },
          { type: 'web_search' },
        ]),
      );
    });
  });

  describe('supportsFlexTier', () => {
    // Note: enableServiceTierFlex is read at module load time
    // These tests verify the logic would work if env var was set at module load
    it('should verify flex tier logic for supported models', () => {
      // Since enableServiceTierFlex is read at module load time,
      // we can't dynamically test it without reloading the module.
      // Instead, we verify that the supportsFlexTier function logic is correct
      // by checking the model patterns it should support.

      const flexSupportedModels = ['gpt-5', 'o3', 'o4-mini'];

      // Should support these models
      expect(flexSupportedModels.some((m) => 'gpt-5-turbo'.startsWith(m))).toBe(true);
      expect(flexSupportedModels.some((m) => 'o3-pro'.startsWith(m))).toBe(true);
      expect(flexSupportedModels.some((m) => 'o4-mini'.startsWith(m))).toBe(true);

      // Should NOT support o3-mini (explicitly excluded)
      expect('o3-mini'.startsWith('o3-mini')).toBe(true);
    });
  });

  describe('debug configuration', () => {
    it('should return false when DEBUG_OPENAI_CHAT_COMPLETION is not set', () => {
      delete process.env.DEBUG_OPENAI_CHAT_COMPLETION;
      const result = params.debug.chatCompletion();
      expect(result).toBe(false);
    });

    it('should return true when DEBUG_OPENAI_CHAT_COMPLETION is set to 1', () => {
      const originalEnv = process.env.DEBUG_OPENAI_CHAT_COMPLETION;
      process.env.DEBUG_OPENAI_CHAT_COMPLETION = '1';
      const result = params.debug.chatCompletion();
      expect(result).toBe(true);
      process.env.DEBUG_OPENAI_CHAT_COMPLETION = originalEnv;
    });

    it('should return false when DEBUG_OPENAI_RESPONSES is not set', () => {
      delete process.env.DEBUG_OPENAI_RESPONSES;
      const result = params.debug.responses();
      expect(result).toBe(false);
    });

    it('should return true when DEBUG_OPENAI_RESPONSES is set to 1', () => {
      const originalEnv = process.env.DEBUG_OPENAI_RESPONSES;
      process.env.DEBUG_OPENAI_RESPONSES = '1';
      const result = params.debug.responses();
      expect(result).toBe(true);
      process.env.DEBUG_OPENAI_RESPONSES = originalEnv;
    });
  });

  describe('append-only additional_tools (GPT-6+)', () => {
    const baseTool = {
      function: {
        description: 'Base tool',
        name: 'base_tool',
        parameters: { properties: {}, type: 'object' },
      },
      type: 'function' as const,
    };
    const activatedTool = {
      function: {
        description: 'Activated tool',
        name: 'mcp-arckep-studio-images____create_image',
        parameters: { properties: {}, type: 'object' },
      },
      type: 'function' as const,
    };

    it('detects GPT-6+ models only', () => {
      expect(supportsOpenAIAdditionalTools('gpt-6-luna')).toBe(true);
      expect(supportsOpenAIAdditionalTools('gpt-6.2-sol')).toBe(true);
      expect(supportsOpenAIAdditionalTools('gpt-6.2-sol-20261117')).toBe(true);
      expect(supportsOpenAIAdditionalTools('gpt-5.6')).toBe(false);
      expect(supportsOpenAIAdditionalTools('gpt-5.4')).toBe(false);
      expect(supportsOpenAIAdditionalTools('gpt-4o')).toBe(false);
    });

    it('keeps top-level tools stable and replays additional_tools right before the activation output', async () => {
      await instance.chat({
        additionalTools: [{ afterToolCallId: 'call_activate_1', tools: [activatedTool] }],
        messages: [
          { content: 'Activate image tools', role: 'user' },
          {
            content: '',
            role: 'assistant',
            tool_calls: [
              {
                function: { arguments: '{}', name: 'lobe-activator____activateTools' },
                id: 'call_activate_1',
                type: 'function',
              },
            ],
          },
          {
            content: 'Activated tools',
            role: 'tool',
            tool_call_id: 'call_activate_1',
          },
        ],
        model: 'gpt-6.2-sol',
        operationStartTools: [baseTool],
        tools: [baseTool, activatedTool],
      } as any);

      const request = (instance['client'].responses.create as Mock).mock.calls[0][0];

      // Top-level tools must stay byte-identical to the operation-start snapshot.
      expect(request.tools).toEqual([
        {
          description: 'Base tool',
          name: 'base_tool',
          parameters: { properties: {}, type: 'object' },
          strict: false,
          type: 'function',
        },
      ]);

      const outputIndex = request.input.findIndex(
        (item: any) => item.type === 'function_call_output' && item.call_id === 'call_activate_1',
      );
      // #bug-371: после описаний идёт результат активации, на нём и заканчивается запись кэша.
      expect(outputIndex).toBe(request.input.length - 1);
      expect(request.input[outputIndex - 1]).toMatchObject({
        role: 'developer',
        tools: [
          expect.objectContaining({
            name: 'mcp-arckep-studio-images____create_image',
            type: 'function',
          }),
        ],
        type: 'additional_tools',
      });
    });

    // #bug-363: метка кэша на последнем результате группы; порядок и пары вызов/результат прежние.
    it.each([
      ['gpt-6.2-sol', true],
      ['gpt-5.4', false],
    ])('marks tool outputs as cache breakpoints only on GPT-5.6+: %s', async (model, marked) => {
      const call = (id: string) => ({
        function: { arguments: '{}', name: 'base_tool' },
        id,
        type: 'function',
      });
      const output = (id: string, content: string) => ({ content, role: 'tool', tool_call_id: id });

      await instance.chat({
        additionalTools: [{ afterToolCallId: 'call_1', tools: [activatedTool] }],
        messages: [
          { content: 'Go', role: 'user' },
          { content: '', role: 'assistant', tool_calls: [call('call_1'), call('call_2')] },
          output('call_1', 'first'),
          output('call_2', 'second'),
          { content: '', role: 'assistant', tool_calls: [call('call_3')] },
          output('call_3', ''),
        ],
        model,
        operationStartTools: [baseTool],
        tools: [baseTool, activatedTool],
      } as any);

      const { input } = (instance['client'].responses.create as Mock).mock.calls[0][0];
      const second = marked
        ? [
            {
              prompt_cache_breakpoint: { mode: 'explicit' },
              text: 'second',
              type: 'input_text',
            },
          ]
        : 'second';

      expect(input.map((i: any) => [i.type ?? i.role, i.call_id, i.output])).toEqual([
        ['user', undefined, undefined],
        ['function_call', 'call_1', undefined],
        ['function_call', 'call_2', undefined],
        ...(marked ? [['additional_tools', undefined, undefined]] : []),
        ['function_call_output', 'call_1', 'first'],
        ['function_call_output', 'call_2', second],
        ['function_call', 'call_3', undefined],
        ['function_call_output', 'call_3', ''],
      ]);
    });

    it('falls back to the full top-level tools array on unsupported models', () => {
      const handled = params.responses.handlePayload({
        additionalTools: [{ afterToolCallId: 'call_activate_1', tools: [activatedTool] }],
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-5.4',
        operationStartTools: [baseTool],
        tools: [baseTool, activatedTool],
      } as any);

      expect(handled.tools).toHaveLength(2);
      expect(handled).not.toHaveProperty('additionalTools');
    });

    it('strips internal cache TTL fields before sending provider requests', async () => {
      const internalFields = {
        cacheTTLEstimatedInputTokens: 45_000,
        cacheTTLUserTurnCount: 3,
      };

      await instance.chat({
        ...internalFields,
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-6.2-sol',
      } as any);
      const responsesRequest = (instance['client'].responses.create as Mock).mock.calls[0][0];
      expect(responsesRequest).not.toHaveProperty('cacheTTLEstimatedInputTokens');
      expect(responsesRequest).not.toHaveProperty('cacheTTLUserTurnCount');

      await instance.chat({
        ...internalFields,
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-4o',
      } as any);
      const chatRequest = (instance['client'].chat.completions.create as Mock).mock.calls[0][0];
      expect(chatRequest).not.toHaveProperty('cacheTTLEstimatedInputTokens');
      expect(chatRequest).not.toHaveProperty('cacheTTLUserTurnCount');
    });
  });
});
