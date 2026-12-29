import { resolveGenerationInputProjection } from './generation-input-projection.js';

// A completed supplier job can still be waiting for its local file, including after restart.
export function videoTaskPresentation(data) {
    const task = data.mediaTaskBinding;
    const interrupted = data.videoId && task?.remoteTaskId === data.videoId &&
        task.localStatus === 'interrupted' && task.generation === 'completed' && task.publication !== 'completed';
    if (interrupted) {
        return {
            state: 'interrupted',
            text: task.acquisition === 'failed'
                ? '视频已生成，下载未完成。恢复原任务即可重新获取视频，无需再次生成。'
                : '视频已生成，保存未完成。请恢复原任务，无需再次生成。'
        };
    }
    const running = ['processing', 'queued', 'submitted'].includes(data.videoStatus);
    return {
        state: data.videoUrl ? 'success' : running ? 'progress' : 'idle',
        text: typeof data.videoStatusText === 'string' && data.videoStatusText.trim() || '运行后显示视频结果'
    };
}

/**
 * 视频生成卡片的只读协议契约摘要。
 * 这个纯函数同时供初始渲染和模型切换后的 DOM 更新使用。
 */
export function describeVideoProtocolCard(protocol, modelId) {
    const projection = resolveGenerationInputProjection({ protocol, modelId, taskType: 'video' });
    return {
        isDeclared: projection.isDeclared,
        isIncomplete: projection.isIncomplete,
        isUnmatched: projection.isUnmatched,
        summary: projection.summary
    };
}
