// One row per wire. The first texel holds length and sample count, followed
// by world coordinates at equal distances. Only changed paths need uploading.
const ROW_WIDTH = 512;
const ARROWS = 6;
const MAX_PIXELS = 6_000_000;

const vertex = `#version 300 es
precision highp float;
uniform highp sampler2D routes;
uniform vec2 viewport;
uniform vec3 camera;
uniform float travel;
out vec2 local;
out float opacity;
void main() {
    int row = gl_InstanceID / ${ARROWS};
    int index = gl_InstanceID % ${ARROWS};
    vec2 meta = texelFetch(routes, ivec2(0, row), 0).xy;
    float padding = min(28., meta.x * .18);
    float span = meta.x - padding * 2.;
    float count = clamp(floor(span / 32.), 1., ${ARROWS}.);
    if (float(index) >= count) { gl_Position = vec4(2., 2., 0., 1.); return; }
    float spacing = span / count;
    float distanceAlong = float(index) * spacing + mod(travel, spacing);
    float sampleIndex = (distanceAlong + padding) * meta.y / meta.x;
    int i = int(sampleIndex) + 1;
    vec2 a = texelFetch(routes, ivec2(i, row), 0).xy;
    vec2 b = texelFetch(routes, ivec2(i+1, row), 0).xy;
    vec2 tangent = (b-a) / max(length(b-a), .0001);
    local = vec2((gl_VertexID & 1) == 0 ? -12. : 5., gl_VertexID < 2 ? -9. : 9.);
    vec2 world = mix(a, b, fract(sampleIndex)) + mat2(tangent, vec2(-tangent.y, tangent.x)) * local;
    vec2 screen = (world * camera.z + camera.xy) / viewport;
    gl_Position = vec4(screen * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
    opacity = .4 + .5 * sin(3.14159265 * distanceAlong / span);
}`;

const fragment = `#version 300 es
precision highp float;
uniform vec4 tint;
in vec2 local;
in float opacity;
out vec4 color;
void main() {
    // Distance to a round-capped chevron. Fold both halves into one segment.
    vec2 p = vec2(local.x, abs(local.y));
    vec2 arm = vec2(-7., 4.);
    float d = length(p - arm * clamp(dot(p, arm) / dot(arm, arm), 0., 1.));
    float aa = max(.001, fwidth(d) * .5);
    float stroke = 1. - smoothstep(1.25-aa, 1.25+aa, d);
    float alpha = tint.a * opacity * (stroke + (1.-stroke) * .25 * exp(-.2*d*d));
    color = vec4(tint.rgb * alpha, alpha);
}`;

function createPipeline(gl) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        return null;
    }
    gl.useProgram(program);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const uniform = name => gl.getUniformLocation(program, name);
    return { program, texture, camera: uniform('camera'), viewport: uniform('viewport'),
        travel: uniform('travel'), tint: uniform('tint') };
}

export function createConnectionFlowGpu(container) {
    const doc = container.ownerDocument;
    const view = doc?.defaultView;
    if (!view?.WebGL2RenderingContext || !view.ResizeObserver) return null;
    const canvas = doc.createElement('canvas');
    let gl;
    try {
        gl = canvas.getContext('webgl2', { antialias: false, depth: false, failIfMajorPerformanceCaveat: true });
    } catch {
        return null;
    }
    if (!gl) return null;
    let pipeline = createPipeline(gl);
    if (!pipeline) return null;
    canvas.className = 'connection-flow-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    container.appendChild(canvas);
    let width = container.clientWidth, height = container.clientHeight;
    const resize = new view.ResizeObserver(([entry]) => {
        width = entry.contentRect.width;
        height = entry.contentRect.height;
    });
    resize.observe(container);
    const maxRows = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const packed = new Float32Array(ROW_WIDTH * 2);
    const rows = [];
    let capacity = 0, theme;
    function hide() {
        if (canvas.hidden) return;
        canvas.hidden = true;
        container.classList.remove('has-gpu-flow');
    }
    function release() {
        hide();
        if (canvas.width !== 1 || canvas.height !== 1) canvas.width = canvas.height = 1;
        rows.length = 0;
    }
    canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        hide();
        pipeline = null;
    });
    canvas.addEventListener('webglcontextrestored', () => {
        pipeline = createPipeline(gl);
        capacity = 0;
        theme = undefined;
    });

    function draw(wires, camera, now) {
        if (!pipeline || gl.isContextLost() || !width || !height || !wires.length || wires.length > maxRows) return false;
        if (capacity < wires.length) {
            capacity = Math.min(maxRows, Math.max(16, capacity * 2, wires.length));
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, ROW_WIDTH, capacity, 0, gl.RG, gl.FLOAT, null);
            rows.length = 0;
        }
        for (let row = 0; row < wires.length; row++) {
            const { pathData, sampler, totalLength, path } = wires[row];
            if (rows[row] === pathData) continue;
            const steps = Math.min(ROW_WIDTH - 2, Math.ceil(totalLength / 3));
            packed[0] = totalLength;
            packed[1] = steps;
            if (sampler) {
                sampler.writeUniformPoints(packed, 2, steps);
            } else {
                for (let i = 0; i <= steps; i++) {
                    const point = path.getPointAtLength(i * totalLength / steps);
                    packed[2 * i + 2] = point.x;
                    packed[2 * i + 3] = point.y;
                }
            }
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, steps + 2, 1, gl.RG, gl.FLOAT, packed);
            rows[row] = pathData;
        }
        const ratio = Math.min(view.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (width * height)), maxRows / Math.max(width, height));
        const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        const currentTheme = doc.documentElement.dataset.appTheme || '';
        if (theme !== currentTheme) {
            const channels = view.getComputedStyle(canvas).color.match(/[\d.]+/g)?.map(Number);
            if (!channels || channels.length < 3) return false;
            const [r, g, b, a = 1] = channels;
            gl.uniform4f(pipeline.tint, r / 255, g / 255, b / 255, a);
            theme = currentTheme;
        }
        gl.viewport(0, 0, w, h);
        gl.uniform2f(pipeline.viewport, width, height);
        gl.uniform3f(pipeline.camera, camera.x, camera.y, camera.zoom);
        gl.uniform1f(pipeline.travel, now * .045);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, wires.length * ARROWS);
        if (canvas.hidden) {
            canvas.hidden = false;
            container.classList.add('has-gpu-flow');
        }
        return true;
    }
    function destroy() {
        hide();
        resize.disconnect();
        canvas.remove();
        if (pipeline) {
            gl.deleteTexture(pipeline.texture);
            gl.deleteProgram(pipeline.program);
        }
    }
    return { draw, hide, release, destroy };
}
