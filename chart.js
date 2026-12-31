export function scalePoints(values, width, height, min = Math.min(...values), max = Math.max(...values)) {
  const range = max - min;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  return values.map((v, i) => [i * step, range ? height - ((v - min) / range) * height : height / 2]);
}

// 한국 관례: 오르면 빨강, 내리면 파랑.
export function drawCharts(canvas, charts) {
  const g = canvas.getContext('2d');
  const row = canvas.height / charts.length;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  charts.forEach(({ name, closes }, i) => {
    const change = (closes.at(-1) / closes[0] - 1) * 100;
    const y = i * row;
    g.fillStyle = '#1c2530';
    g.font = `600 ${row * 0.3}px sans-serif`;
    g.textBaseline = 'middle';
    g.fillText(name, 24, y + row * 0.35, 250);
    g.fillStyle = g.strokeStyle = change >= 0 ? '#c62f2f' : '#2559b8';
    g.font = `${row * 0.26}px sans-serif`;
    g.fillText(`${change >= 0 ? '+' : ''}${change.toFixed(1)}%`, 24, y + row * 0.7);
    g.lineWidth = 4;
    g.lineJoin = 'round';
    g.beginPath();
    for (const [px, py] of scalePoints(closes, canvas.width - 324, row * 0.64)) g.lineTo(300 + px, y + row * 0.18 + py);
    g.stroke();
  });
}
