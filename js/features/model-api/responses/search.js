export function summarizeSearch(result, search) {
    const data = type => result.search.filter(e => e.type === 'search.' + type).map(e => e.data);
    const enabled = search && search.mode !== 'off';
    const verified = data('completed').some(entry => entry?.executed === true);
    const status = !enabled ? 'disabled' : data('failed').length ? 'failed' : verified ? 'verified'
        : data('completed').some(entry => entry?.executed === false) ? 'not_used' : 'unverified';
    const sources = data('source.added');
    const warnings = [...result.warnings];
    if (status === 'verified' && !sources.length) warnings.push('search_sources_missing');
    if (search?.mode === 'required' && status !== 'verified') warnings.push('required_search_unmet');
    return { warnings, searchEvidence: { status, kind: search?.kind ?? 'web', sources,
        queries: [...new Set(data('query'))], images: data('image.added').slice(0, 12), citations: result.citations } };
}
