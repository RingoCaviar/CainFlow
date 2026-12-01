// A completed task wakes the dispatcher. All active tasks notify the same
// waiter, so a long-running branch never accumulates listeners as siblings finish.
export async function runReadyWorkflowNodes({ order, plan, isActive, canStart, dependencySettled, runNode }) {
    const capacity = plan.agentSequential ? 1 : plan.imageBatch ? 4 : Infinity;
    const remaining = new Set(order);
    const active = new Set();
    let wake, failure;
    try {
        while (isActive()) {
            const completion = new Promise(resolve => { wake = resolve; });
            for (const id of remaining) {
                if (active.size >= capacity) break;
                if (!canStart(id)) continue;
                const dependencies = plan.incomingConnectionsByNode[id] || [];
                if (!dependencies.every(edge => dependencySettled(edge.from.nodeId))) continue;
                remaining.delete(id);
                const task = Promise.resolve().then(() => isActive() && runNode(id))
                    .catch(error => { failure = error; })
                    .finally(() => { active.delete(task); wake(); });
                active.add(task);
            }
            if (!active.size) break;
            await completion;
            if (failure) throw failure;
        }
    } finally {
        await Promise.allSettled(active);
    }
}
