import { SnapshotError } from './errors.js';

export const TRANSFER_CHUNK_SIZE = 4 * 1024 * 1024;

const INJECT_FILES = ['inject/codec.js', 'inject/agent.js'];
const TIMEOUTS = {
  probe: 20000,
  collect: 300000,
  chunk: 30000,
  apply: 300000,
  abort: 5000,
};

const readyTabs = new Set();
const pendingInjections = new Map();

function translateInjectionError(error) {
  const text = error?.message || String(error);
  if (/file:\/\//i.test(text)) {
    return new SnapshotError(
      '无法访问本地文件页面：请在扩展详情页开启「允许访问文件网址」后重试。',
      { code: 'file-access', cause: error },
    );
  }
  if (
    /cannot access contents of (the page|url)|extensions gallery cannot be scripted|chrome:\/\//i.test(
      text,
    )
  ) {
    return new SnapshotError(
      '无法访问当前页面。Chrome 内部页面、应用商店和部分内置页面不允许扩展读取。',
      { code: 'unsupported-page', cause: error },
    );
  }
  return new SnapshotError(`无法在当前页面运行脚本：${text}`, {
    code: 'inject-failed',
    cause: error,
  });
}

function translateMessageError(error) {
  if (error instanceof SnapshotError) return error;
  const text = error?.message || String(error);
  if (/Receiving end does not exist|Could not establish connection/i.test(text)) {
    return new SnapshotError('页面脚本不可用，请刷新页面后重试。', {
      code: 'no-receiver',
      cause: error,
    });
  }
  if (/No tab with id|Invalid tab ID/i.test(text)) {
    return new SnapshotError('目标标签页已关闭，请重新打开要操作的站点。', {
      code: 'tab-gone',
      cause: error,
    });
  }
  return new SnapshotError(text, { code: 'agent-error', cause: error });
}

async function call(tabId, message, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, message, { frameId: 0 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new SnapshotError('页面响应超时，请稍后重试或刷新页面。', { code: 'timeout' }),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    throw translateMessageError(error);
  } finally {
    clearTimeout(timer);
  }
}

async function inject(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: INJECT_FILES,
    });
  } catch (error) {
    throw translateInjectionError(error);
  }
}

export async function ensureAgent(tabId) {
  if (readyTabs.has(tabId)) {
    try {
      const pong = await call(tabId, { type: 'SNAP_PING' }, TIMEOUTS.probe);
      if (pong?.ok) return pong;
    } catch {
      readyTabs.delete(tabId);
    }
  }

  if (!pendingInjections.has(tabId)) {
    const pending = (async () => {
      await inject(tabId);
      const pong = await call(tabId, { type: 'SNAP_PING' }, TIMEOUTS.probe);
      if (!pong?.ok || pong.codec === false) {
        throw new SnapshotError('页面脚本未就绪，请刷新页面后重试。', {
          code: 'agent-not-ready',
        });
      }
      readyTabs.add(tabId);
      return pong;
    })().finally(() => {
      pendingInjections.delete(tabId);
    });
    pendingInjections.set(tabId, pending);
  }

  return pendingInjections.get(tabId);
}

function isRetryable(error) {
  return (
    error instanceof SnapshotError &&
    ['no-receiver', 'timeout', 'agent-not-ready', 'agent-error'].includes(error.code)
  );
}

async function withAgentRetry(tabId, operation) {
  try {
    await ensureAgent(tabId);
    return await operation();
  } catch (error) {
    if (!isRetryable(error)) throw error;
    readyTabs.delete(tabId);
    await ensureAgent(tabId);
    return operation();
  }
}

export async function probeTab(tabId) {
  return withAgentRetry(tabId, async () => {
    const result = await call(tabId, { type: 'SNAP_PROBE' }, TIMEOUTS.probe);
    if (!result?.ok) {
      throw new SnapshotError(result?.error || '无法读取当前页面信息。', { code: 'probe-failed' });
    }
    return result;
  });
}

export async function collectSnapshot(tabId, payload) {
  return withAgentRetry(tabId, async () => {
    const meta = await call(
      tabId,
      {
        type: 'SNAP_COLLECT',
        sections: payload.sections,
        cookies: payload.cookies,
        appVersion: payload.appVersion,
      },
      TIMEOUTS.collect,
    );
    if (!meta?.ok) {
      throw new SnapshotError(meta?.error || '导出失败，请稍后重试。', { code: 'collect-failed' });
    }
    if (!meta.jobId || !Number.isInteger(meta.size)) {
      throw new SnapshotError('页面返回的导出任务无效。', { code: 'collect-invalid' });
    }

    const jobId = meta.jobId;
    try {
      const parts = [];
      let offset = 0;
      let guard = 0;
      while (offset < meta.size) {
        guard += 1;
        if (guard > 100000) throw new SnapshotError('快照数据异常，已停止读取。');
        const response = await call(
          tabId,
          {
            type: 'SNAP_READ',
            jobId,
            offset,
            length: TRANSFER_CHUNK_SIZE,
          },
          TIMEOUTS.chunk,
        );
        if (!response?.ok || typeof response.chunk !== 'string') {
          throw new SnapshotError(response?.error || '读取快照分块失败。', {
            code: 'read-failed',
          });
        }
        if (response.chunk.length === 0) {
          throw new SnapshotError('快照数据读取中断，请重试。', { code: 'read-truncated' });
        }
        parts.push(response.chunk);
        offset += response.chunk.length;
      }
      const text = parts.join('');
      if (text.length !== meta.size) {
        throw new SnapshotError('快照数据不完整，请重试。', { code: 'read-incomplete' });
      }
      return {
        text,
        size: meta.size,
        counts: meta.counts,
        warnings: meta.warnings || [],
        source: meta.source,
        sections: meta.sections || [],
      };
    } finally {
      call(tabId, { type: 'SNAP_RELEASE', jobId }, TIMEOUTS.chunk).catch(() => {});
    }
  });
}

export async function applySnapshot(tabId, text, options) {
  await ensureAgent(tabId);

  const chunkCount = Math.max(1, Math.ceil(text.length / TRANSFER_CHUNK_SIZE));
  const begin = await call(
    tabId,
    {
      type: 'SNAP_IMPORT_BEGIN',
      chunkCount,
      totalLength: text.length,
    },
    TIMEOUTS.probe,
  );
  if (!begin?.ok || !begin.transferId) {
    throw new SnapshotError(begin?.error || '无法开始恢复流程。', { code: 'apply-begin-failed' });
  }

  const transferId = begin.transferId;
  const abort = () =>
    call(tabId, { type: 'SNAP_IMPORT_ABORT', transferId }, TIMEOUTS.abort).catch(() => {});

  try {
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * TRANSFER_CHUNK_SIZE;
      const data = text.slice(start, start + TRANSFER_CHUNK_SIZE);
      const response = await call(
        tabId,
        {
          type: 'SNAP_IMPORT_CHUNK',
          transferId,
          index,
          data,
        },
        TIMEOUTS.chunk,
      );
      if (!response?.ok) {
        throw new SnapshotError(response?.error || '传输快照失败。', {
          code: 'apply-chunk-failed',
        });
      }
    }

    const result = await call(
      tabId,
      {
        type: 'SNAP_IMPORT_COMMIT',
        transferId,
        options,
      },
      TIMEOUTS.apply,
    );
    if (!result?.ok) {
      throw new SnapshotError(result?.error || '恢复失败，请稍后重试。', {
        code: result?.code || 'apply-failed',
      });
    }
    return result.report;
  } catch (error) {
    await abort();
    throw error;
  }
}

/**
 * Agent progress messages are best-effort; the callback is only invoked for
 * the tab currently being operated on.
 */
export function onAgentProgress(handler) {
  const listener = (message, sender) => {
    if (!message || message.type !== 'SNAP_PROGRESS') return;
    try {
      handler(message, sender);
    } catch {
      /* ignore UI callback errors */
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => chrome.runtime.onMessage.removeListener(listener);
}

export function forgetAgent(tabId) {
  readyTabs.delete(tabId);
}
