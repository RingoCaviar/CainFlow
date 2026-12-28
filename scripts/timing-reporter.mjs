import { relative, resolve } from 'node:path';

export function timing(data) {
    const { name, file, details } = data;
    const wrapper = file && resolve(name) === resolve(file);
    return JSON.stringify({
        file: file ? relative(process.cwd(), file).replaceAll('\\', '/') : name,
        name: wrapper ? '' : name,
        kind: wrapper ? '文件' : details.type === 'suite' ? '套件' : '用例',
        ms: details.duration_ms,
        status: data.skip || data.todo ? '跳过' : details.passed ? '通过' : '失败'
    }) + '\n';
}

export default async function* reporter(events) {
    for await (const { type, data } of events) {
        if (type === 'test:complete') yield timing(data);
    }
}
