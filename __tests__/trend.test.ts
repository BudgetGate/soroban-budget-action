import { renderTrendSvg } from '../src/trend';

describe('renderTrendSvg', () => {
  it('draws each function, escapes its name, and keeps a gap as a break in the line', () => {
    const snapshots = [
      { functions: [{ name: 'alpha', cpu_instructions: 100 }, { name: 'beta<&"\'>', cpu_instructions: 50 }] },
      { functions: [{ name: 'beta<&"\'>', cpu_instructions: 60 }] },
      { functions: [{ name: 'alpha', cpu_instructions: 300 }, { name: 'beta<&"\'>', cpu_instructions: 70 }] },
    ];

    const svg = renderTrendSvg(snapshots);

    expect(svg).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(svg).toContain('<title id="title">Budget Gate trend</title>');
    expect(svg).toContain('<desc id="desc">CPU instructions per function over the last 3 measurements. Gaps in the history are drawn as gaps.</desc>');
    // An SVG shown through <img> cannot inherit the page's colour, so the text is a grey that
    // reads on both GitHub themes.
    expect(svg).toContain('fill="#6b7280"');
    expect(svg).not.toContain('currentColor');
    expect(svg).toContain('beta&lt;&amp;&quot;&#39;&gt;');

    // alpha is absent from the middle snapshot, so its line has two separate move commands and no line across the gap.
    const alphaPath = svg.match(/<path d="([^"]+)" fill="none" stroke="#2563eb"/);
    expect(alphaPath).not.toBeNull();
    const alphaD = alphaPath![1]!;
    expect(alphaD.match(/M /g)).toHaveLength(2);
    expect(alphaD.match(/L /g)).toBeNull();

    // Two alpha points and three beta points; nothing is drawn at the missing value.
    expect(svg.match(/<circle /g)).toHaveLength(5);
    expect(svg).not.toContain('NaN');
  });

  it('only breaks the line for a missing function and joins consecutive values', () => {
    const snapshots = [
      { functions: [{ name: 'f', cpu_instructions: 10 }] },
      { functions: [{ name: 'f', cpu_instructions: 20 }] },
      { functions: [{ name: 'f', cpu_instructions: 30 }] },
    ];

    const svg = renderTrendSvg(snapshots);
    const path = svg.match(/<path d="([^"]+)" fill="none" stroke="#2563eb"/);
    expect(path).not.toBeNull();
    const lineD = path![1]!;
    expect(lineD.match(/M /g)).toHaveLength(1);
    expect(lineD.match(/L /g)).toHaveLength(2);
    expect(svg.match(/<circle /g)).toHaveLength(3);
  });

  it('returns a valid empty chart when there are no functions or values', () => {
    const svg = renderTrendSvg([{}, { functions: [] }, { functions: [{ name: 'missing' }] }]);

    expect(svg).toContain('<svg ');
    expect(svg).toContain('</svg>');
    expect(svg).not.toContain('NaN');
    expect(svg).not.toContain('Infinity');
  });

  it('centers a single measurement without dividing by zero', () => {
    const svg = renderTrendSvg([{ functions: [{ name: 'one', cpu_instructions: 5 }] }]);

    expect(svg).toContain('<circle cx="336.0"');
    expect(svg).not.toContain('NaN');
  });

  it('reads only cpu_instructions, so another field name or a string is a gap', () => {
    const svg = renderTrendSvg([
      { functions: [{ name: 'f', cpu_instructions: 10 }] },
      { functions: [{ name: 'f', cpu: 20 }] },
      { functions: [{ name: 'f', cpu_instructions: '30' }] },
      { functions: [{ name: 'f', cpu_instructions: null }] },
      { functions: [{ function: 'g', cpu_instructions: 40 }] },
    ]);
    expect(svg.match(/<circle /g)).toHaveLength(1);
    expect(svg).not.toContain('>g<');
  });
});
