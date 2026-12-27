export async function within(promise, milliseconds, message) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), milliseconds);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

export async function stopChild(child, closed, socket, graceMs = 2000) {
    if (!child) return;
    const running = () => child.pid && child.exitCode === null && child.signalCode === null;
    try {
        if (running()) {
            if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
            else child.kill('SIGTERM');
        }
        await within(closed, graceMs, 'Process did not stop gracefully');
    } catch {
        if (running()) child.kill('SIGKILL');
        await within(closed, 5000, `Process ${child.pid} did not close`);
    } finally {
        socket?.close();
    }
}
