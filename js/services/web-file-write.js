export async function digest(blob) {
    const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

export async function writeFile(handle, contents) {
    const writer = await handle.createWritable();
    try {
        await writer.write(contents);
        await writer.close();
    } catch (error) {
        // A failed close can leave the stream already closed.
        try { await writer.abort(); } catch { /* Preserve the original failure. */ }
        throw error;
    }
}

// Callers own file allocation, rollback and publication of the verified bytes.
export async function writeVerifiedFile(handle, blob, expectedHash, failureMessage) {
    await writeFile(handle, blob);
    const file = await handle.getFile();
    if (file.size !== blob.size || await digest(file) !== expectedHash) throw new Error(failureMessage);
    return file;
}
