import test from 'node:test';
import { withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import assert from 'node:assert/strict';
import {
    COMMERCE_IMAGE_SET_PRESETS, COMMERCE_SHOT_CANDIDATE_LIMIT, appendCommerceSceneShot,
    buildCommerceImageSetImagePrompt, confirmCommerceSceneShot,
    createCommerceImageSetPlan as plan, commerceImageSetPlanningSettingsKey, commerceImageSetSourceKey, commerceShotPlanKey,
    getCommerceImageSetCandidateAssetKeys, getCommerceImageSetHistoryAssetKeys, getCommerceSceneSummary,
    getCommerceShotCandidates, getGeneratableCommerceImageSetShots,
    getRunnableCommerceImageSetShots, getUnfinishedCommerceImageSetShots, normalizeCommerceImageSetPlan,
    isCommerceShotImageStale, normalizeCommerceImageSetState, preserveCommerceImageSetExportResults,
    rememberCommerceShotCandidate, removeCommerceSceneShot, restoreCommerceShotCandidateDraft, reviseCommerceDetailPage as revise, setCommerceShotFinalized,
    updateCommerceProductInfoField, updateCommerceSceneDescription
} from '../js/features/ecommerce-image-set/commerce-image-set-plan.js';
const createCommerceImageSetPlan = withFixtureGateway(plan);
const reviseCommerceDetailPage = withFixtureGateway(revise);
import { getCommerceShotCopy } from '../js/features/ecommerce-image-set/commerce-shot-copy.js';

const references = ['data:image/png;base64,aGVsbG8='];
const settings = { platformId: 'amazon', mainImageMode: 'original', productNotes: '白色马克杯', plannerModelId: 'vision', plannerProviderId: 'provider',
    selectedShotIds: ['feature', 'main', 'detail'] };
const models = [{ id: 'vision', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }];
const providers = [{ id: 'provider', endpoint: 'https://fixture.test/v1', apikey: 'test' }];

test('淘宝主图将商业主视觉的空间、商品表现和信息分区贯穿规划与出图', async () => {
    let request;
    const planned = await createCommerceImageSetPlan({
        settings: { ...settings, platformId: 'taobao', selectedShotIds: ['main', 'white', 'feature'],
            productInfo: { name: '随行杯', sellingPoints: ['杯盖可拆卸'] },
            visualStyle: { description: '蓝色水彩插画，细腻纸张纹理' } },
        references, models, providers, getProxyHeaders: () => ({}),
        fetchRef: async (_url, options) => {
            request = JSON.parse(options.body);
            const input = JSON.parse(request.messages.at(-1).content[0].text);
            return Response.json({ choices: [{ message: { content: JSON.stringify({ sellingPoints: ['杯盖可拆卸'],
                shots: input.shots.map(({ id }) => ({ id, prompt: '杯子置于蓝色展台，水彩弧线引导视线，左上标题，下部卖点信息带。',
                    headline: '轻松随行', body: '杯盖可拆卸' })) }) } }] });
        }
    });
    const { plan } = planned;
    const input = JSON.parse(request.messages.at(-1).content[0].text);
    const mainDesign = input.shots.find(shot => shot.id === 'main').purpose;
    assert.match(mainDesign, /视觉主题/);
    assert.match(mainDesign, /展台/);
    assert.match(mainDesign, /前.*中.*后/);
    assert.match(mainDesign, /透视/);
    assert.match(mainDesign, /视觉动线/);
    assert.match(mainDesign, /信息带/);
    assert.match(mainDesign, /类目/);

    const system = request.messages.find(message => message.role === 'system').content;
    assert.match(system, /主图.*视觉主题.*空间层次.*信息分区/);
    const main = plan.shots.find(shot => shot.id === 'main');
    const prompt = buildCommerceImageSetImagePrompt({ shot: main, plan });
    assert.match(prompt, /^画面设计：杯子置于蓝色展台，水彩弧线引导视线，左上标题，下部卖点信息带。$/m);
    assert.match(prompt, /视觉动线/);
    assert.match(prompt, /底部信息带/);
    assert.match(prompt, /标题："轻松随行"/);
    assert.match(prompt, /正文："杯盖可拆卸"/);
    assert.doesNotMatch(prompt, /避免独立于画面的底部色条和贴片/);
    assert.match(prompt, /不编造.*价格.*认证/);
    assert.ok(prompt.lastIndexOf('蓝色水彩插画') > prompt.indexOf('图位用途：'));

    const restored = normalizeCommerceImageSetState(JSON.parse(JSON.stringify(planned)));
    const restoredPrompt = buildCommerceImageSetImagePrompt({ shot: restored.plan.shots.find(shot => shot.id === 'main'), plan: restored.plan });
    assert.match(restoredPrompt, /^画面设计：杯子置于蓝色展台，水彩弧线引导视线，左上标题，下部卖点信息带。$/m);

    const feature = buildCommerceImageSetImagePrompt({ shot: plan.shots.find(shot => shot.id === 'feature'), plan });
    assert.match(feature, /不强制固定版式/);
    const white = buildCommerceImageSetImagePrompt({ shot: plan.shots.find(shot => shot.id === 'white'), plan });
    assert.match(white, /纯白背景/);
    assert.match(white, /画面不添加标题、正文、标签/);
});

test('淘宝主图规划保留标题和已确认卖点，白底素材独立禁用叠字', async () => {
    let request;
    const drafts = [
        { id: 'main', prompt: '米色层次背景，马克杯在右，标题在左上，正文在标题下方。', headline: '日常随行杯', body: '可拆卸杯盖' },
        { id: 'white', prompt: '纯白背景完整展示马克杯。', headline: '不应出现', body: '白底素材不叠字' }
    ];
    const result = await createCommerceImageSetPlan({
        settings: { ...settings, platformId: 'taobao', selectedShotIds: ['main', 'white'],
            productInfo: { name: '日常随行杯', sellingPoints: ['可拆卸杯盖'] } },
        references, models, providers, getProxyHeaders: () => ({}),
        fetchRef: async (_url, options) => {
            request = JSON.parse(options.body);
            return Response.json({ choices: [{ message: { content: JSON.stringify({ sellingPoints: ['可拆卸杯盖'], shots: drafts }) } }] });
        }
    });
    const requestedShots = JSON.parse(request.messages.at(-1).content[0].text).shots;
    assert.equal(requestedShots[0].allowCopy, true);
    assert.match(requestedShots[0].purpose, /标题/);
    assert.match(requestedShots[0].purpose, /卖点/);
    assert.doesNotMatch(requestedShots[0].purpose, /不添加文案|纯白背景/);
    assert.equal(requestedShots[1].allowCopy, false);

    const restored = normalizeCommerceImageSetState(JSON.parse(JSON.stringify(result)));
    const [main, white] = restored.plan.shots;
    assert.equal(main.headline, '日常随行杯');
    assert.equal(main.body, '可拆卸杯盖');
    const mainPrompt = buildCommerceImageSetImagePrompt({ shot: main, plan: restored.plan, productInfo: restored.productInfo });
    assert.match(mainPrompt, /标题："日常随行杯"/);
    assert.match(mainPrompt, /正文："可拆卸杯盖"/);
    assert.match(mainPrompt, /四周留足安全边距/);
    assert.doesNotMatch(mainPrompt, /画面不添加标题/);
    assert.equal(white.headline, '');
    assert.equal(white.body, '');
    const whitePrompt = buildCommerceImageSetImagePrompt({ shot: white, plan: restored.plan });
    assert.match(whitePrompt, /纯白背景/);
    assert.match(whitePrompt, /画面不添加标题/);

    const rewritten = await createCommerceImageSetPlan({ settings: restored, shotId: 'main',
        references, models, providers, getProxyHeaders: () => ({}),
        fetchRef: async (_url, options) => {
            const input = JSON.parse(JSON.parse(options.body).messages.at(-1).content[0].text);
            assert.deepEqual(input.shots.map(shot => [shot.id, shot.allowCopy]), [['main', true]]);
            return Response.json({ choices: [{ message: { content: JSON.stringify({ shots: [
                { ...drafts[0], headline: '杯盖轻松拆卸', body: '日常随行杯' }
            ] }) } }] });
        }
    });
    assert.equal(rewritten.plan.shots[0].headline, '杯盖轻松拆卸');
    assert.equal(rewritten.plan.shots[0].body, '日常随行杯');
    assert.deepEqual(rewritten.plan.shots[1], white);

    Object.assign(main, { headline: '', body: '' });
    const clearedPrompt = buildCommerceImageSetImagePrompt({ shot: main, plan: restored.plan });
    assert.match(clearedPrompt, /画面不添加标题/);
    assert.doesNotMatch(clearedPrompt, /标题：|正文：/);
});

test('风格控制优先于副图和详情图草稿的冲突视觉要求', async () => {
    let system;
    const visualStyle = { description: '冷蓝水彩插画，标题右对齐' };
    const ids = ['detail', 'detail-overview'];
    const { plan } = await createCommerceImageSetPlan({
        settings: { ...settings, selectedShotIds: ids, visualStyle }, references, models, providers,
        getProxyHeaders: () => ({}),
        fetchRef: async (_url, options) => {
            system = JSON.parse(options.body).messages.find(row => row.role === 'system').content;
            return Response.json({ choices: [{ message: { content: JSON.stringify({ sellingPoints: [],
                shots: ids.map(id => ({ id, prompt: '暖黄商业摄影，标题左对齐', headline: 'Cup', body: '' })) }) } }] });
        }
    });
    assert.match(system, /视觉表达冲突时，以画面风格规范为准/);
    assert.doesNotMatch(system, /每个 prompt 都应写清画面内容、构图和摄影风格/);
    for (const shot of plan.shots.filter(row => row.source === 'generate')) {
        const prompt = buildCommerceImageSetImagePrompt({ shot, plan });
        assert.match(prompt, /冷蓝水彩插画/);
        assert.match(prompt, /视觉表达冲突时，以画面风格规范为准/);
        assert.ok(prompt.lastIndexOf('视觉表达冲突时') > prompt.indexOf('暖黄商业摄影'));
        assert.doesNotMatch(prompt, /遵循画面设计中的文字位置、对齐、字体风格和字色/);
        if (shot.group === 'detail') {
            assert.match(prompt, /整页共用字体与层级/);
            assert.match(prompt, /^标题："Cup"$/m);
        }
        assert.match(prompt, /逐字保留/);
    }
});

test('详情页方案保留模型给出的整页顺序，恢复和追加时补齐启用的图位', async () => {
    const seam = '浅蓝底色跨满宽度，细弧从左下 30% 延续到右侧中线';
    const section = shotId => ({ shotId, layout: 'grid', anchor: 'top-right', transition: 'shared', tone: 'accent', height: 'short',
        composition: '大图搭配圆角参数卡', topEdge: shotId === 'detail-overview' ? '使用另一条线' : '',
        bottomEdge: shotId === 'detail-feature' ? seam : '' });
    const detailPage = { version: 2, theme: { background: '#e9f2ff', foreground: '#001122', accent: '#f8ab62', surface: '#333aaa' },
        guide: { typography: '粗体深蓝标题，正文齐左，层级两档', motif: '重复细弧和圆角参数卡', lighting: '左侧窗光',
            productConsistency: '同一蓝色杯身和透明杯盖', readingFlow: '先解释杯盖，再展示整体' },
        sections: [section('detail-feature'), section('detail-overview')] };
    const copy = '带盖杯\n\n杯盖可拆\n方便冲洗';
    const { plan, ...state } = await createCommerceImageSetPlan({
        settings: { ...settings, selectedShotIds: ['detail-overview', 'detail-feature'] }, references, models, providers,
        fetchRef: async (_url, options) => {
            const messages = JSON.parse(options.body).messages;
            const request = JSON.parse(messages.at(-1).content[0].text);
            assert.deepEqual(request.detailSections.map(({ shotId }) => shotId), ['detail-overview', 'detail-feature']);
            assert.match(messages[0].content, /连续阅读的详情长图/);
            return Response.json({ choices: [{ message: { content: JSON.stringify({ sellingPoints: ['可拆杯盖'], detailPage,
                shots: request.shots.map(({ id }) => ({ id, prompt: '窗边柔光，保留杯盖和杯身比例', copy })) }) } }] });
        }
    });
    assert.deepEqual(plan.detailPage, detailPage);
    assert.ok(plan.shots.every(shot => shot.detailAssetKind === 'finished' && shot.detailPageGuideKey));
    const [second, first] = plan.shots.map(shot => buildCommerceImageSetImagePrompt({ shot, plan }));
    assert.ok(plan.shots.every(shot => shot.copy === copy));
    for (const prompt of [first, second]) {
        assert.ok(prompt.includes(copy));
        assert.match(prompt, /粗体深蓝标题.*正文齐左/);
        assert.match(prompt, /同一蓝色杯身和透明杯盖/);
        assert.match(prompt, /大图搭配圆角参数卡/);
    }
    assert.match(first, /连续详情页第 1 \/ 2 屏/);
    assert.match(second, /连续详情页第 2 \/ 2 屏/);
    const boundary = (prompt, label) => prompt.split('\n').find(line => line.startsWith(label)).slice(label.length);
    assert.equal(boundary(first, '下边缘：'), boundary(second, '上边缘：'));
    assert.ok(boundary(first, '下边缘：').includes(seam));
    assert.doesNotMatch(second, /使用另一条线/);
    const restored = normalizeCommerceImageSetState({ ...state, plan });
    assert.deepEqual(restored.plan.detailPage, detailPage);
    restored.results = plan.shots.map(shot => ({ shotId: shot.id, status: 'completed', detailAssetKind: 'clean',
        assetKey: `media:raw_${shot.id}`, detailOutputKey: `media:rendered_${shot.id}` }));
    preserveCommerceImageSetExportResults(restored);
    assert.deepEqual(restored.previousExportResults.map(({ outputKey }) => outputKey), ['media:rendered_detail-feature', 'media:rendered_detail-overview']);
    assert.deepEqual(getCommerceImageSetHistoryAssetKeys(restored).sort(), [
        'media:raw_detail-feature', 'media:raw_detail-overview', 'media:rendered_detail-feature', 'media:rendered_detail-overview'
    ]);
    assert.equal(appendCommerceSceneShot(restored, 'detail', 'scene-extra').detailAssetKind, 'finished');
    assert.deepEqual(restored.plan.detailPage.sections.slice(0, 2), detailPage.sections);
    assert.equal(restored.plan.detailPage.sections.at(-1).shotId, 'scene-extra');
    const reduced = normalizeCommerceImageSetState({ ...restored, selectedShotIds: ['detail-feature', 'scene-extra'] });
    assert.deepEqual(reduced.plan.detailPage.sections.map(({ shotId }) => shotId), ['detail-feature', 'scene-extra']);
    assert.equal(removeCommerceSceneShot(reduced, 'scene-extra'), true);
    assert.deepEqual(reduced.plan.detailPage.sections, [section('detail-feature')]);
    assert.equal(reduced.plan.sourceKey, plan.sourceKey);
});

test('版式修订共享边缘时更新相邻两屏的生图依据，并保护定稿', async () => {
    const first = 'detail-overview';
    const second = 'detail-feature';
    const input = { ...settings, selectedShotIds: [first, second] };
    const sourceKey = await commerceImageSetSourceKey({ settings: input, references });
    const state = normalizeCommerceImageSetState({ ...input, plan: { version: 1, sourceKey, confirmed: true, sellingPoints: [],
        detailPage: { version: 2, sections: [{ shotId: first, bottomEdge: '米色底横向延续' }, { shotId: second }] },
        shots: [{ id: first, prompt: '原有主视觉', copy: '轻松随行' }, { id: second, prompt: '展示杯盖', copy: '可拆杯盖\n简单冲洗' }] } });
    state.results = state.plan.shots.map(shot => ({ shotId: shot.id, status: 'completed', detailAssetKind: 'finished',
        assetKey: `media:${shot.id}`, planKey: commerceShotPlanKey(shot) }));
    const options = { settings: state, references, models, providers, shotId: second, description: '上一屏的米色沿蓝色曲线过渡',
        fetchRef: async () => Response.json({ choices: [{ message: { content: JSON.stringify({
            detailPage: { sections: [{ shotId: second, topEdge: '细蓝色曲线从左下延续到右侧中线' }] }
        }) } }] }) };
    assert.equal(setCommerceShotFinalized(state, first, true), true);
    await assert.rejects(reviseCommerceDetailPage(options), /详情首屏.*先解锁/);
    assert.equal(state.plan.confirmed, true);
    assert.equal(setCommerceShotFinalized(state, first, false), true);
    const revised = await reviseCommerceDetailPage(options);
    assert.equal(revised.plan.confirmed, false);
    assert.deepEqual(revised.plan.shots.map(shot => shot.copy), state.plan.shots.map(shot => shot.copy));
    assert.deepEqual(revised.results, state.results);
    assert.ok(revised.plan.shots.every((shot, index) => isCommerceShotImageStale(shot, revised.results[index])));
    assert.deepEqual(getUnfinishedCommerceImageSetShots(revised).map(shot => shot.id), [first, second]);
});

test('commerce candidate counts are bounded and do not change the approved plan identity', async () => {
    for (const invalid of [undefined, 0, 9, 2.5, '3', Infinity]) {
        assert.equal(normalizeCommerceImageSetState({ ...settings, candidateCount: invalid }).candidateCount, undefined);
    }
    assert.equal(normalizeCommerceImageSetState({ ...settings, candidateCount: 8 }).candidateCount, 8);
    assert.equal(await commerceImageSetSourceKey({ settings: { ...settings, candidateCount: 3 }, references }),
        await commerceImageSetSourceKey({ settings, references }));
    const saved = normalizeCommerceImageSetState({ ...settings, results: [
        { shotId: 'detail', status: 'completed', assetKey: 'media:partial', candidateProgress: { completed: 1, total: 3 } },
        { shotId: 'feature', status: 'completed', assetKey: 'media:invalid', candidateProgress: { completed: 1, total: 9 } }
    ] });
    assert.deepEqual(saved.results[0].candidateProgress, { completed: 1, total: 3 });
    assert.equal(saved.results[1].candidateProgress, undefined);
});

test('replanning with a different reference keeps candidates without passing an identical draft off as a current image', async () => {
    let detectedName = '马克杯';
    const options = {
        models, providers, getProxyHeaders: (_url, _method, headers) => headers,
        fetchRef: async () => Response.json({ choices: [{ message: {
            content: JSON.stringify({ productInfo: { name: detectedName }, shots: [{ id: 'feature', prompt: '突出商品主体' }] })
        } }] })
    };
    const saved = await createCommerceImageSetPlan({ ...options, settings: { ...settings, selectedShotIds: ['feature'] }, references });
    const shot = saved.plan.shots[0];
    rememberCommerceShotCandidate(saved, shot, 'media:old-product');
    saved.results = [{ shotId: shot.id, status: 'completed', assetKey: 'media:old-product', planKey: commerceShotPlanKey(shot) }];
    detectedName = '白色陶瓷杯';
    const reanalyzed = await createCommerceImageSetPlan({ ...options, settings: saved, references });
    assert.notEqual(reanalyzed.plan.sourceKey, saved.plan.sourceKey);
    assert.equal(reanalyzed.results[0]?.assetKey, 'media:old-product', 'AI rephrasing with the same reference retains the output');
    assert.equal(reanalyzed.results[0]?.previousVersion, true);
    const replanned = await createCommerceImageSetPlan({ ...options, settings: saved, references: ['data:image/png;base64,d29ybGQ='] });
    assert.equal(commerceShotPlanKey(replanned.plan.shots[0]), commerceShotPlanKey(shot));
    assert.deepEqual(getUnfinishedCommerceImageSetShots(replanned).map(item => item.id), ['feature']);
    assert.equal(getCommerceShotCandidates(replanned, 'feature')[0].assetKey, 'media:old-product');
    assert.equal(replanned.previousExportResults[0].outputKey, 'media:old-product');
    assert.equal(replanned.previousExportResults[0].retained, true);
    assert.deepEqual(getCommerceImageSetHistoryAssetKeys(replanned), ['media:old-product']);
    const legacy = { ...replanned, candidates: [], previousExportResults: replanned.previousExportResults
        .map(({ retained, ...row }) => row) };
    assert.deepEqual(getCommerceImageSetHistoryAssetKeys(legacy), [], 'legacy export metadata does not claim ownership');
});

test('commerce persists bounded candidate history and a finalization only for the exact completed shot', () => {
    const plan = normalizeCommerceImageSetPlan({ sellingPoints: [], shots: [
        { id: 'detail', prompt: '保留杯盖特写' }, { id: 'feature', prompt: '产品全貌' }
    ] }, 'amazon', settings.selectedShotIds, settings);
    Object.assign(plan, { sourceKey: 'valid-key', confirmed: true });
    const candidate = (shotId, key, aspect = '1:1') => ({
        shotId, assetKey: `media:${key}`, aspect, draft: { prompt: `保留${key}`, headline: '候选标题', body: '候选正文' }
    });
    const restored = normalizeCommerceImageSetState({ ...settings, plan,
        results: [{ shotId: 'detail', status: 'completed', assetKey: 'media:A' },
            { shotId: 'feature', status: 'failed', error: '未完成', finalized: true }],
        candidates: [candidate('detail', 'A'), candidate('detail', 'A'), candidate('feature', 'F'),
            candidate('detail', 'wrong-aspect', '9:16'), candidate('detail', 'B'), candidate('detail', 'C'),
            candidate('detail', 'D'), candidate('detail', 'E'), candidate('unknown', 'X')]
    });
    assert.equal(setCommerceShotFinalized(restored, 'feature', true), false);
    assert.equal(setCommerceShotFinalized(restored, 'detail', true), true);
    assert.equal(normalizeCommerceImageSetState(restored).results[0].finalized, true);
    assert.deepEqual(getGeneratableCommerceImageSetShots(restored).map(shot => shot.id), ['main', 'feature']);
    assert.deepEqual(getCommerceImageSetCandidateAssetKeys(restored), ['media:A', 'media:F', 'media:B', 'media:C', 'media:D', 'media:E']);
    assert.equal(getCommerceShotCandidates(restored, 'detail').length, 5);
    assert.equal(getCommerceShotCandidates(restored, 'detail')[0].draft.prompt, '保留A');
    assert.equal(setCommerceShotFinalized(restored, 'detail', false), true);
    assert.deepEqual(getGeneratableCommerceImageSetShots(restored).map(shot => shot.id), ['main', 'detail', 'feature']);
});

test('the platform-aware planner sends the original product photo and returns an unconfirmed plan with a real Amazon main image', async () => {
    assert.deepEqual(Object.keys(COMMERCE_IMAGE_SET_PRESETS), ['taobao', 'jd', 'pinduoduo', 'douyin', 'amazon']);
    const mixedSettings = { ...settings, selectedShotIds: [...settings.selectedShotIds, 'detail-overview'],
        galleryAspect: '4:3', detailAspect: '2:3' };
    const expectedIds = ['detail', 'feature', 'detail-overview'];
    let request;
    const { plan } = await createCommerceImageSetPlan({
        settings: mixedSettings, references, models, providers,
        getProxyHeaders: (_url, _method, headers) => headers,
        fetchRef: async (path, options) => {
            request = { path, headers: options.headers, body: JSON.parse(options.body) };
            const content = JSON.stringify({ sellingPoints: ['杯柄便于握持'],
                shots: expectedIds.toReversed().map(id => ({ id, prompt: `展示${id}视图`,
                    ...(id === 'detail-overview' ? { headline: 'A cup for every day', body: 'A sturdy handle for a comfortable grip' } : {}) })) });
            return Response.json({ choices: [{ message: { content } }] });
        }
    });
    assert.equal(request.path, '/proxy');
    assert.equal(request.headers.Authorization, undefined);
    const systemPrompt = request.body.messages.find(message => message.role === 'system').content;
    assert.match(systemPrompt, /展示目标、核心构图意图/);
    assert.match(systemPrompt, /文字布局.*位置、对齐、层级、字体风格和字色/);
    assert.match(systemPrompt, /不在 prompt 中重复实际文案/);
    const input = request.body.messages.at(-1).content;
    assert.match(input[0].text, /白色马克杯/);
    const requestedShots = JSON.parse(input[0].text).shots;
    assert.deepEqual(requestedShots.map(({ id, group, aspect }) => [id, group, aspect]), [
        ['detail', 'gallery', '4:3'], ['feature', 'gallery', '4:3'], ['detail-overview', 'detail', '2:3']
    ]);
    assert.ok(requestedShots.every(shot => shot.allowCopy && shot.purpose));
    assert.equal(input[1].image_url.url, references[0]);
    assert.equal(plan.confirmed, false);
    assert.deepEqual(plan.sellingPoints, ['杯柄便于握持']);
    assert.deepEqual(plan.shots.map(shot => shot.id), ['main', ...expectedIds]);
    assert.equal(plan.shots[0].source, 'reference');
    assert.equal(plan.shots[0].prompt, '');
    assert.equal(plan.shots.find(shot => shot.id === 'feature').headline, '杯柄便于握持');
    assert.equal(plan.shots.find(shot => shot.id === 'detail-overview').headline, 'A cup for every day');
    assert.notEqual(plan.sourceKey, await commerceImageSetSourceKey({ settings: mixedSettings, references: ['data:image/png;base64,d29ybGQ='] }));
    assert.notEqual(plan.sourceKey, await commerceImageSetSourceKey({ settings: { ...mixedSettings, selectedShotIds: ['detail'] }, references }));
    assert.notEqual(plan.sourceKey, await commerceImageSetSourceKey({ settings: { ...mixedSettings, detailAspect: '3:4' }, references }));
    assert.equal(plan.sourceKey, await commerceImageSetSourceKey({ settings: { ...mixedSettings, visualStyle: plan.visualStyle, imageModelId: 'choose-after-planning' }, references }));
    const restored = normalizeCommerceImageSetState({ ...mixedSettings, plan });
    assert.deepEqual(restored.plan.shots, plan.shots);
});

test('the image model receives the composition and only the latest approved copy for a shot', () => {
    const plan = normalizeCommerceImageSetPlan({ sellingPoints: ['可拆杯盖'], shots: [{
        id: 'detail-overview', prompt: '暖色侧光，马克杯位于下半幅，上方留白中的标题居左，暖灰无衬线字。',
        headline: '初稿标题', body: '原始说明'
    }] }, 'amazon', ['detail-overview']);
    const shot = { ...plan.shots[0], headline: '外出好携带', body: '  ' };
    const prompt = buildCommerceImageSetImagePrompt({ shot, plan, productNotes: '带一个杯盖' });
    assert.match(prompt, /亚马逊.*详情首屏.*9:16/);
    assert.ok(prompt.includes(shot.prompt));
    assert.match(prompt, /已确认的商品资料：带一个杯盖/);
    assert.match(prompt, /已确认的卖点：可拆杯盖/);
    assert.match(prompt, /同一次出图.*文案排版/);
    assert.match(prompt, /^标题："外出好携带"$/m);
    assert.doesNotMatch(prompt, /^正文：|初稿标题|原始说明/m);
});

test('a saved shot sends its complete multiline copy and layout instructions to the image model', () => {
    const copy = '大标题：No Additives,\nPreservative Free\n\n副标题：Contains Only Sodium Chloride and Purified Water'
        + '\n\n0% Medications\n0% Preservatives\n0% Buffers\n0% Other Irritants';
    const state = normalizeCommerceImageSetState({ ...settings, selectedShotIds: ['feature'],
        plan: { version: 1, sourceKey: 'saved', sellingPoints: [], shots: [{ id: 'feature', prompt: '杯子右侧留白', copy }] } });
    const shot = state.plan.shots[0];
    assert.equal(shot.copy, copy);
    const prompt = buildCommerceImageSetImagePrompt({ shot, plan: state.plan });
    assert.ok(prompt.includes(copy));
    assert.notEqual(commerceShotPlanKey(shot), commerceShotPlanKey({ ...shot, copy: `${copy}\n另一个卖点` }));

    rememberCommerceShotCandidate(state, shot, 'media:prior-copy');
    shot.copy = '';
    const restored = normalizeCommerceImageSetState(state);
    assert.equal(getCommerceShotCopy(restored.plan.shots[0]), '');
    const candidate = getCommerceShotCandidates(restored, 'feature')[0];
    assert.equal(restoreCommerceShotCandidateDraft(restored, candidate), true);
    assert.equal(getCommerceShotCopy(restored.plan.shots[0]), copy);
});

test('saved legacy shot copy appears together and an explicitly cleared copy stays empty', () => {
    const legacy = { headline: '带盖杯', body: '塑料杯盖可拆卸。' };
    assert.equal(getCommerceShotCopy(legacy), '标题：带盖杯\n\n正文：塑料杯盖可拆卸。');
    assert.equal(getCommerceShotCopy({ ...legacy, copy: '' }), '');
});

test('a finished detail panel sends its full copy to the image model for direct lettering', () => {
    const copy = '在杯身右侧排版，保留左侧留白\n大标题：安心随行\n\n副标题：可拆杯盖，方便清洁\n日常携带\n家中使用';
    const state = normalizeCommerceImageSetState({ ...settings, selectedShotIds: ['detail-overview'],
        plan: { version: 1, sourceKey: 'saved', sellingPoints: [],
            detailPage: { version: 2, sections: [{ shotId: 'detail-overview' }] },
            shots: [{ id: 'detail-overview', prompt: '窗边柔光', copy }] } });
    const shot = state.plan.shots[0];
    assert.equal(shot.detailAssetKind, 'finished');
    const prompt = buildCommerceImageSetImagePrompt({ shot, plan: state.plan });
    assert.ok(prompt.includes(copy));
    assert.match(prompt, /在同一次出图中完成商品画面与文案排版/);
    assert.notEqual(commerceShotPlanKey(shot), commerceShotPlanKey({ ...shot, copy: '' }));
});

test('explicit copy language applies to planning, rewriting and image prompt lettering', async () => {
    const requests = [];
    const options = { references, models, providers, fetchRef: async (_path, { body }) => {
        const { messages } = JSON.parse(body);
        const system = messages.find(message => message.role === 'system').content;
        const input = JSON.parse(messages.at(-1).content[0].text);
        requests.push({ system, input });
        const shots = input.shots.map(({ id }) => id === 'feature' ? { id, prompt: '展示杯柄', copy: '' } : {
            id, prompt: '用柔光突出马克杯', copy: `${input.currentShot ? '毎日使えるマグ' : '持ちやすいマグ'}\n\n手になじむ持ち手`
        });
        return Response.json({ choices: [{ message: { content: JSON.stringify({
            ...(input.currentShot ? {} : { sellingPoints: ['杯柄好握'] }), shots
        }) } }] });
    } };
    const planned = await createCommerceImageSetPlan({
        ...options, settings: { ...settings, copyLanguage: 'ja' }
    });
    const rewritten = await createCommerceImageSetPlan({ ...options, settings: planned, shotId: 'detail' });
    assert.equal(planned.copyLanguage, 'ja');
    assert.equal(planned.plan.copyLanguage, 'ja');
    for (const { input, system } of requests) {
        assert.equal(input.copyLanguage, 'ja');
        assert.match(system, /文案 copy 使用日语/);
    }
    assert.equal(requests[1].input.currentShot.copy, '持ちやすいマグ\n\n手になじむ持ち手');
    assert.deepEqual(planned.productInfo.sellingPoints, ['杯柄好握']);
    assert.equal(planned.plan.shots.find(shot => shot.id === 'feature').copy, '');
    const detail = rewritten.plan.shots.find(shot => shot.id === 'detail');
    assert.equal(detail.copy, '毎日使えるマグ\n\n手になじむ持ち手');
    const prompt = buildCommerceImageSetImagePrompt({ shot: detail, plan: rewritten.plan });
    assert.match(prompt, /图中文字语言：日语/);
    assert.ok(prompt.includes(detail.copy));
    assert.notEqual(planned.plan.sourceKey, await commerceImageSetSourceKey({ settings: { ...planned, copyLanguage: 'fr' }, references }));
    const restored = normalizeCommerceImageSetState({ ...planned, copyLanguage: 'fr', plan: { ...planned.plan, confirmed: true } });
    assert.equal(restored.plan.copyLanguage, 'ja');
    assert.equal(restored.plan.stale, true);
    assert.equal(restored.plan.confirmed, false);
});

test('a blank or no-copy slot still preserves original product labels without adding copy', () => {
    const plan = normalizeCommerceImageSetPlan({ sellingPoints: [], shots: [
        { id: 'detail', prompt: '对焦杯身。' }, { id: 'white', prompt: '白底正面展示。' }
    ] }, 'taobao', ['detail', 'white'], { copyLanguage: 'ja' });
    const [blankCopy, noCopy] = plan.shots;
    for (const shot of [blankCopy, { ...noCopy, headline: '不支持的文案', body: '额外说明' }]) {
        const prompt = buildCommerceImageSetImagePrompt({ shot, plan });
        assert.match(prompt, /不添加标题、正文、标签或水印，保留参考图中商品和包装原有的文字与商标/);
        assert.doesNotMatch(prompt, /^(?:标题|正文|图中文字语言)：|不支持的文案|额外说明/m);
    }
});

test('the planner requires at least one selection and rejects a response containing an unselected platform slot', async () => {
    await assert.rejects(createCommerceImageSetPlan({ settings: { ...settings, selectedShotIds: [] }, references, models, providers,
        fetchRef: () => assert.fail('No request should be sent for an empty selection.') }), /选择.*图位/);
    await assert.rejects(createCommerceImageSetPlan({ settings: { ...settings, selectedShotIds: ['detail'] }, references, models, providers,
        fetchRef: async () => Response.json({ choices: [{ message: { content: JSON.stringify({
            sellingPoints: [], shots: [{ id: 'detail', prompt: '展示杯盖' }, { id: 'scene', prompt: '桌面' }]
        }) } }] }) }), /未知图位/);
});

test('loading a pre-selection workflow preserves the approved set and its original source key', async () => {
    const { selectedShotIds, ...legacy } = settings;
    const allIds = ['main', 'angle', 'detail', 'feature', 'scene', 'included'];
    const sourceKey = '51602be35ee0c4ed2e5a78f8b3315dfc2d9efa3d0ff487f613e285e12e454303';
    const loaded = normalizeCommerceImageSetState({ ...legacy, plan: { version: 1, platformId: 'amazon', confirmed: true,
        sourceKey, sellingPoints: [], shots: allIds.map(id => ({ id, prompt: '展示商品' })) } });
    assert.deepEqual(loaded.selectedShotIds, allIds);
    assert.equal(loaded.copyLanguage, 'auto');
    assert.equal(loaded.plan.copyLanguage, 'auto');
    assert.equal(loaded.plan.confirmed, true);
    assert.ok(loaded.plan.shots.every(shot => shot.group === 'gallery' && shot.aspect === '1:1' && !shot.headline && !shot.body));
    assert.equal(await commerceImageSetSourceKey({ settings: loaded, references }), sourceKey);
    assert.deepEqual(normalizeCommerceImageSetState(legacy).selectedShotIds, []);
    const reduced = normalizeCommerceImageSetState({ ...loaded, selectedShotIds });
    assert.deepEqual(reduced.plan.shots.map(shot => shot.id), ['main', 'detail', 'feature']);
    assert.equal(reduced.plan.confirmed, true);
    assert.equal(reduced.plan.sourceKey, sourceKey);
    assert.equal(await commerceImageSetSourceKey({ settings: reduced, references }), sourceKey);
});

test('restoring a draft allows a cleared prompt while planner responses and missing shot drafts are rejected', async () => {
    const selectedShotIds = ['detail', 'feature'];
    const raw = { sellingPoints: [], shots: [{ id: 'detail', prompt: '' }, { id: 'feature', prompt: '展示杯柄' }] };
    const saved = { ...settings, selectedShotIds, plan: { ...raw, version: 1, sourceKey: 'saved-key' } };
    const restored = normalizeCommerceImageSetState(JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(restored.plan?.shots.map(({ id, prompt }) => [id, prompt]), [['detail', ''], ['feature', '展示杯柄']]);
    assert.throws(() => normalizeCommerceImageSetPlan(raw, 'amazon', selectedShotIds), /缺少.*画面说明/);
    assert.equal(normalizeCommerceImageSetState({ ...saved, plan: { ...saved.plan, shots: raw.shots.slice(1) } }).plan, null);
    assert.equal(normalizeCommerceImageSetState({ ...saved, plan: { ...saved.plan, shots: [{ id: 'detail' }, raw.shots[1]] } }).plan, null);
});

test('恢复方案仍补齐原图首图和待规划场景占位，不将其视为未规划预设图位', () => {
    const selectedShotIds = ['main', 'feature', 'scene-draft'];
    const restored = normalizeCommerceImageSetState({ ...settings, selectedShotIds,
        customScenes: [{ id: 'scene-draft', group: 'gallery', description: '厨房台面' }],
        plan: { version: 1, sourceKey: 'saved-key', confirmed: true, sellingPoints: [],
            shots: [{ id: 'feature', prompt: '展示杯盖', headline: '可拆卸杯盖' }] }
    });
    assert.ok(restored.plan);
    assert.deepEqual(restored.plan.shots.map(shot => shot.id), ['main', 'feature', 'scene-draft']);
    assert.equal(restored.plan.shots[0].source, 'reference');
    assert.equal(restored.plan.shots[2].prompt, '');
    assert.equal(restored.plan.shots[2].sceneConfirmed, false);
    assert.deepEqual(getRunnableCommerceImageSetShots(restored).map(shot => shot.id), ['main', 'feature']);
    assert.deepEqual(normalizeCommerceImageSetState(JSON.parse(JSON.stringify(restored))).plan, restored.plan);
});

test('恢复时拒绝重复、未知或遗漏现有图位的原规划集合', () => {
    const saved = { ...settings, plan: { version: 1, sourceKey: 'saved-key', confirmed: true, sellingPoints: [],
        shots: [{ id: 'main' }, { id: 'detail', prompt: '杯盖特写' }, { id: 'feature', prompt: '展示杯柄' }] } };
    const legacy = normalizeCommerceImageSetState(saved);
    assert.ok(legacy.plan);
    assert.deepEqual(legacy.plan.plannedShotIds, ['main', 'detail', 'feature']);
    for (const plannedShotIds of [
        ['main', 'detail', 'detail', 'feature'],
        ['main', 'detail', 'feature', 'unknown'],
        ['main', 'detail']
    ]) {
        assert.equal(normalizeCommerceImageSetState({ ...saved, plan: { ...saved.plan, plannedShotIds } }).plan, null);
    }
});

test('restoring older completed images records a stable baseline for each generated shot', () => {
    const restored = normalizeCommerceImageSetState({ ...settings,
        plan: { version: 1, sourceKey: 'saved-key', sellingPoints: [],
            shots: [{ id: 'main' }, { id: 'detail', prompt: '展示杯身', headline: '商品细节', body: '保留纹理' },
                { id: 'feature', prompt: '展示杯柄' }] },
        results: ['main', 'detail', 'feature'].map(shotId => ({ shotId, status: 'completed', assetKey: `media:${shotId}` }))
    });
    const [originalPhoto, detail, feature] = restored.results;
    assert.equal(originalPhoto.planKey, undefined);
    assert.ok(detail.planKey);
    assert.ok(feature.planKey);

    const [, detailShot, featureShot] = restored.plan.shots;
    assert.equal(isCommerceShotImageStale(detailShot, detail), false);
    assert.equal(isCommerceShotImageStale({ ...detailShot, prompt: ' 展示杯身 ', headline: '商品细节 ' }, detail), false);
    detailShot.body = '新版本正文';
    const reopened = normalizeCommerceImageSetState(JSON.parse(JSON.stringify(restored)));
    assert.deepEqual(reopened.results, restored.results);
    assert.equal(isCommerceShotImageStale(reopened.plan.shots[1], reopened.results[1]), true);
    assert.equal(isCommerceShotImageStale(featureShot, feature), false);
});

test('platform slots reject an unexpected AI-generated shot and retain real-product first images', () => {
    for (const id of ['taobao', 'jd', 'pinduoduo', 'douyin', 'amazon']) {
        const platform = COMMERCE_IMAGE_SET_PRESETS[id];
        const shots = platform.shots.map(item => ({ id: item.id, source: 'generate', aspect: '3:2', group: 'unexpected',
            prompt: '展示商品', headline: '  商品\n标题  ', body: '句'.repeat(70) }));
        const plan = normalizeCommerceImageSetPlan({ sellingPoints: [], shots }, id);
        assert.equal(plan.shots[0].source, id === 'douyin' ? 'reference' : 'generate');
        assert.equal(plan.shots[0].headline, id === 'taobao' ? '商品 标题' : '');
        assert.equal(plan.shots[0].body, id === 'taobao' ? '句'.repeat(64) : '');
        assert.ok(plan.shots.filter(shot => shot.group === 'gallery').every(shot => shot.aspect === '1:1'));
        const detailShots = plan.shots.filter(shot => shot.group === 'detail');
        assert.deepEqual(detailShots.map(shot => shot.id), ['detail-overview', 'detail-feature', 'detail-closeup', 'detail-scene']);
        assert.ok(detailShots.every(shot => shot.aspect === '9:16' && shot.headline === '商品 标题' && shot.body.length === 64));
        assert.throws(() => normalizeCommerceImageSetPlan({ sellingPoints: [], shots: [...shots, { id: 'other', prompt: '新增' }] }, id), /未知图位/);
    }
});

async function baseScenePlan() {
    const input = { ...settings, selectedShotIds: ['scene', 'detail-overview'], galleryAspect: '4:5', detailAspect: '3:4' };
    const sourceKey = await commerceImageSetSourceKey({ settings: input, references });
    return normalizeCommerceImageSetState({ ...input, plan: { version: 1, sourceKey, confirmed: true,
        sellingPoints: ['好拿取'], shots: [{ id: 'scene', prompt: '厨房台面展示马克杯' }, { id: 'detail-overview', prompt: '侧光展示杯柄' }] },
        results: [{ shotId: 'scene', status: 'completed', assetKey: 'media:gallery' },
            { shotId: 'detail-overview', status: 'completed', assetKey: 'media:detail' }] });
}

test('supplemental scenes persist in each group without changing an existing source key, plan or results', async () => {
    const state = await baseScenePlan();
    const original = structuredClone(state);
    const gallery = appendCommerceSceneShot(state, 'gallery');
    const detail = appendCommerceSceneShot(state, 'detail');
    const focusedKey = commerceImageSetPlanningSettingsKey(state, gallery.id);
    const secondGallery = appendCommerceSceneShot(state, 'gallery');
    assert.notEqual(secondGallery.id, gallery.id);
    assert.match(gallery.id, /^scene-/);
    assert.equal(commerceImageSetPlanningSettingsKey(state, gallery.id), focusedKey);
    const restored = normalizeCommerceImageSetState(JSON.parse(JSON.stringify(state)));
    assert.equal(restored.plan.sourceKey, original.plan.sourceKey);
    assert.equal(restored.plan.confirmed, true);
    assert.equal(await commerceImageSetSourceKey({ settings: restored, references }), original.plan.sourceKey);
    assert.deepEqual(restored.plan.shots.map(({ id, aspect }) => [id, aspect]), [
        ['scene', '4:5'], [gallery.id, '4:5'], [secondGallery.id, '4:5'], ['detail-overview', '3:4'], [detail.id, '3:4']
    ]);
    assert.deepEqual(restored.plan.shots.filter(shot => !shot.customScene), original.plan.shots);
    assert.deepEqual(restored.results, original.results);
    assert.deepEqual(getRunnableCommerceImageSetShots(restored), original.plan.shots);
    assert.deepEqual(getUnfinishedCommerceImageSetShots(restored), []);
});

test('deleting an unlocked supplemental scene removes its output records and keeps the other slots in order', async () => {
    const state = await baseScenePlan();
    const original = structuredClone(state);
    const removed = appendCommerceSceneShot(state, 'gallery', 'scene-removed');
    const kept = appendCommerceSceneShot(state, 'gallery', 'scene-kept');
    const detail = appendCommerceSceneShot(state, 'detail', 'scene-detail');
    Object.assign(removed, { prompt: '窗边马克杯', sceneSummary: '窗边展示商品' });
    assert.equal(confirmCommerceSceneShot(state, removed.id), true);
    state.results.push({ shotId: removed.id, status: 'completed', assetKey: 'media:removed', planKey: commerceShotPlanKey(removed) });
    rememberCommerceShotCandidate(state, removed, 'media:candidate');
    rememberCommerceShotCandidate(state, original.plan.shots[0], 'media:presetCandidate');
    preserveCommerceImageSetExportResults(state);

    assert.equal(setCommerceShotFinalized(state, removed.id, true), true);
    const locked = structuredClone(state);
    assert.equal(removeCommerceSceneShot(state, removed.id), false);
    assert.equal(removeCommerceSceneShot(state, 'scene'), false, 'the preset scene is still selected');
    assert.deepEqual(state, locked);

    assert.equal(setCommerceShotFinalized(state, removed.id, false), true);
    assert.equal(removeCommerceSceneShot(state, removed.id), true);
    assert.equal(removeCommerceSceneShot(state, removed.id), false);
    assert.deepEqual(state.customScenes.map(({ id }) => id), [kept.id, detail.id]);
    assert.deepEqual(state.selectedShotIds, ['scene', kept.id, 'detail-overview', detail.id]);
    assert.deepEqual(state.plan.shots.map(({ id, label }) => [id, label]), [
        ['scene', original.plan.shots[0].label], [kept.id, '场景图 1'],
        ['detail-overview', original.plan.shots[1].label], [detail.id, '场景图 1']
    ]);
    assert.deepEqual(state.plan.shots.filter(shot => !shot.customScene), original.plan.shots);
    assert.equal(state.plan.confirmed, true);
    assert.equal(await commerceImageSetSourceKey({ settings: state, references }), original.plan.sourceKey);
    assert.deepEqual(state.results, original.results);
    assert.deepEqual(getCommerceImageSetCandidateAssetKeys(state), ['media:presetCandidate']);
    assert.deepEqual(state.previousExportResults.map(({ shotId }) => shotId), ['scene', 'detail-overview']);
    assert.deepEqual(normalizeCommerceImageSetState(state), state);
});

test('a scene planner takes the optional brief, sees existing scenes and needs explicit confirmation', async () => {
    const state = await baseScenePlan();
    const current = appendCommerceSceneShot(state, 'gallery');
    const suggested = appendCommerceSceneShot(state, 'detail');
    updateCommerceSceneDescription(state, current.id, '  咖啡店窗边的工作桌  ');
    assert.equal(confirmCommerceSceneShot(state, current.id), false);
    const requests = [];
    const options = { references, models, providers, fetchRef: async (_path, { body }) => {
        const { messages } = JSON.parse(body);
        const input = JSON.parse(messages.at(-1).content[0].text);
        requests.push({ input, system: messages[0].content });
        return Response.json({ choices: [{ message: { content: JSON.stringify({
            shots: [{ id: input.shots[0].id, prompt: '将商品置于画面中部的桌面', sceneSummary: '窗边柔光衬托杯身', headline: '日常用杯' }]
        }) } }] });
    } };
    const first = await createCommerceImageSetPlan({ ...options, settings: state, shotId: current.id });
    const reviewed = first.plan.shots.find(({ id }) => id === current.id);
    assert.equal(reviewed.sceneSummary, '窗边柔光衬托杯身');
    assert.equal(getCommerceSceneSummary(reviewed), '窗边柔光衬托杯身');
    reviewed.prompt = '办公室桌面展示随行杯';
    const saved = normalizeCommerceImageSetState(first);
    rememberCommerceShotCandidate(saved, saved.plan.shots.find(({ id }) => id === current.id), 'media:office');
    assert.equal(getCommerceSceneSummary(getCommerceShotCandidates(saved, current.id)[0].draft), '办公室桌面展示随行杯');
    const second = await createCommerceImageSetPlan({ ...options, settings: saved, shotId: suggested.id });
    assert.deepEqual(requests.map(({ input }) => [input.sceneDescription, input.shots[0].group, input.shots[0].aspect]),
        [['咖啡店窗边的工作桌', 'gallery', '4:5'], ['', 'detail', '3:4']]);
    assert.deepEqual(requests[0].input.existingScenes.map(({ summary }) => summary), ['厨房台面展示马克杯']);
    assert.deepEqual(requests[1].input.existingScenes.map(({ summary }) => summary), ['厨房台面展示马克杯', '办公室桌面展示随行杯']);
    assert.match(requests[1].system, /sceneSummary/);
    assert.equal(first.plan.confirmed, true);
    assert.equal(first.plan.shots.find(({ id }) => id === current.id).sceneSummary, '窗边柔光衬托杯身');
    assert.equal(second.plan.shots.find(({ id }) => id === suggested.id).sceneConfirmed, false);
    assert.deepEqual(second.results, state.results);
    assert.deepEqual(getUnfinishedCommerceImageSetShots(second), []);
    assert.equal(confirmCommerceSceneShot(second, suggested.id), true);
    assert.deepEqual(getUnfinishedCommerceImageSetShots(second).map(({ id }) => id), [suggested.id]);
    assert.equal(updateCommerceSceneDescription(second, suggested.id, '早餐桌边'), true);
    const reset = second.plan.shots.find(({ id }) => id === suggested.id);
    assert.deepEqual([reset.sceneSummary, reset.prompt, reset.sceneConfirmed, reset.sceneNeedsReview],
        ['窗边柔光衬托杯身', '将商品置于画面中部的桌面', false, true]);
    assert.deepEqual(getUnfinishedCommerceImageSetShots(second), []);
    assert.equal(second.plan.confirmed, true);
});

test('replanning keeps scene drafts and only revokes approval when that scene’s inputs change', async () => {
    const state = await baseScenePlan();
    const scene = appendCommerceSceneShot(state, 'detail');
    updateCommerceSceneDescription(state, scene.id, '书桌旁');
    const options = { references, models, providers, fetchRef: async (_path, { body }) => {
        const { messages } = JSON.parse(body);
        const input = JSON.parse(messages.at(-1).content[0].text);
        if (!input.currentShot) assert.ok(input.shots.every(({ id }) => id !== scene.id), 'bulk planning only requests presets');
        return Response.json({ choices: [{ message: { content: JSON.stringify({
            ...(input.currentShot ? {} : { sellingPoints: input.productInfo.sellingPoints }),
            shots: input.shots.map(({ id }) => ({ id, prompt: '柔光照在杯身上', sceneSummary: '窗边马克杯', headline: '保留此标题' }))
        }) } }] });
    } };
    const planned = await createCommerceImageSetPlan({ ...options, settings: state, shotId: scene.id });
    assert.equal(confirmCommerceSceneShot(planned, scene.id), true);
    const approved = planned.plan.shots.find(({ id }) => id === scene.id);
    const completed = { shotId: scene.id, status: 'completed', assetKey: 'media:supplemental', planKey: commerceShotPlanKey(approved) };
    planned.results.push(completed);
    const refreshed = await createCommerceImageSetPlan({ ...options, settings: planned });
    const refreshedScene = refreshed.plan.shots.find(({ id }) => id === scene.id);
    assert.deepEqual(refreshedScene, { ...approved, detailAssetKind: 'finished', detailPageGuideKey: refreshedScene.detailPageGuideKey });
    assert.ok(refreshedScene.detailPageGuideKey);
    assert.deepEqual(refreshed.results.map(({ assetKey }) => assetKey), ['media:gallery', 'media:detail', completed.assetKey]);
    const unrelated = await createCommerceImageSetPlan({ ...options, settings: {
        ...planned, selectedShotIds: [...planned.selectedShotIds, 'feature'], galleryAspect: '1:1'
    } });
    assert.deepEqual(unrelated.plan.shots.find(({ id }) => id === scene.id), refreshedScene);
    const relevantSettings = structuredClone(planned);
    updateCommerceProductInfoField(relevantSettings, 'details', '带有可拆洗杯盖');
    const relevant = await createCommerceImageSetPlan({ ...options, settings: relevantSettings });
    const updated = relevant.plan.shots.find(({ id }) => id === scene.id);
    assert.equal(updated.headline, approved.headline);
    assert.equal(updated.prompt, approved.prompt);
    assert.equal(updated.sceneConfirmed, false);
    assert.equal(updated.sceneNeedsReview, true);
    assert.equal(relevant.results.find(({ shotId }) => shotId === scene.id)?.previousVersion, true);
    const resized = await createCommerceImageSetPlan({ ...options, settings: { ...planned, detailAspect: '9:16' } });
    const resizedDraft = resized.plan.shots.find(({ id }) => id === scene.id);
    assert.equal(resizedDraft.aspect, '9:16');
    assert.equal(resizedDraft.prompt, approved.prompt);
    assert.equal(resizedDraft.sceneNeedsReview, true);
    assert.equal(resized.results.some(({ shotId }) => shotId === scene.id), false);
    assert.equal(resized.previousExportResults.find(({ shotId }) => shotId === scene.id)?.aspect, '3:4');
    const changed = await createCommerceImageSetPlan({ ...options, settings: planned, references: ['data:image/png;base64,d29ybGQ='] });
    const pending = changed.plan.shots.find(({ id }) => id === scene.id);
    assert.equal(pending.description, '书桌旁');
    assert.equal(pending.prompt, approved.prompt);
    assert.equal(pending.headline, approved.headline);
    assert.equal(pending.sceneConfirmed, false);
    assert.equal(pending.sceneNeedsReview, true);
    assert.deepEqual(changed.results, []);
    assert.equal(changed.previousExportResults.find(row => row.shotId === scene.id)?.referenceContentKey, planned.plan.referenceContentKey);
});
