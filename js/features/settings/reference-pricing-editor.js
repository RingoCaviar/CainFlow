import { normalizeReferencePrices, REFERENCE_PRICE_UNITS, REFERENCE_PRICE_CONDITIONS } from '../execution/reference-pricing.js';

export function createReferencePricingEditor(document, model, providers, { save, onError }) {
    const root = document.createElement('details');
    root.className = 'model-reference-pricing';
    const heading = document.createElement('summary'); heading.textContent = '参考单价'; root.append(heading);
    const rows = document.createElement('div'); rows.className = 'card-field'; root.append(rows);
    const status = document.createElement('p'); status.setAttribute('role', 'status'); root.append(status);
    const add = document.createElement('button'); add.type = 'button'; add.textContent = '添加参考单价'; root.append(add);
    const commit = document.createElement('button'); commit.type = 'button'; commit.textContent = '保存参考单价'; root.append(commit);
    const field = (parent, title, input) => {
        const label = document.createElement('label'); label.className = 'card-field'; label.textContent = title;
        input.setAttribute('aria-label', title); label.append(input); parent.append(label); return input;
    };
    const select = (options, value) => {
        const input = document.createElement('select'); input.className = 'ui-select';
        for (const [key, title] of options) {
            const option = document.createElement('option'); option.value = key; option.textContent = title; input.append(option);
        }
        input.value = value; return input;
    };
    const input = (value, type = 'text') => { const element = document.createElement('input'); element.type = type; element.value = value ?? ''; return element; };
    const activeProviders = providers.filter(provider => model.providerIds?.includes(provider.id) || model.providerId === provider.id);
    const providerOptions = activeProviders.map(provider => [provider.id, provider.name || provider.id]);
    function appendRow(price = {}) {
        const item = document.createElement('div'); item.className = 'reference-price-row card-field';
        const controls = {
            providerId: field(item, '供应商', select(providerOptions, price.providerId || providerOptions[0]?.[0] || '')),
            currency: field(item, '币种', input(price.currency || 'CNY')),
            unit: field(item, '计价单位', select(Object.entries(REFERENCE_PRICE_UNITS), price.unit || 'request')),
            amount: field(item, '单价', input(price.amount, 'number'))
        };
        controls.amount.min = '0'; controls.amount.step = 'any';
        const conditions = Object.fromEntries(Object.entries(REFERENCE_PRICE_CONDITIONS).map(([key, label]) => [key, field(item, `${label}（可选）`, input(price.conditions?.[key]))]));
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '删除单价'; remove.addEventListener('click', () => item.remove());
        item.append(remove); rows.append(item);
        item.readPrice = () => ({ providerId: controls.providerId.value, currency: controls.currency.value, unit: controls.unit.value,
            amount: controls.amount.value.trim() === '' ? NaN : Number(controls.amount.value),
            conditions: Object.fromEntries(Object.entries(conditions).filter(([, control]) => control.value.trim()).map(([key, control]) => [key, control.value.trim()])) });
    }
    for (const price of model.referencePrices || []) appendRow(price);
    add.disabled = !activeProviders.length;
    add.addEventListener('click', () => appendRow());
    commit.addEventListener('click', () => {
        try {
            model.referencePrices = normalizeReferencePrices([...rows.children].map(row => row.readPrice()));
            save(); status.textContent = '参考单价已保存';
        } catch (error) { status.textContent = error.message; onError?.(error.message); }
    });
    return root;
}
