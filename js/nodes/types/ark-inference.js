export const arkInferenceNode = {
    type: 'ArkInference',
    title: '方舟推理',
    cssClass: 'node-ark-inference',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m12 3 9 5v8l-9 5-9-5V8l9-5Z"/><path d="m3 8 9 5 9-5m-9 5v8"/></svg>',
    inputs: [
        { name: 'prompt', type: 'text', label: '文本输入' },
        { name: 'params', type: 'params', label: '自定义参数' }
    ],
    outputs: [{ name: 'text', type: 'text', label: 'JSON 结果' }],
    defaultWidth: 410,
    defaultHeight: 330
};
