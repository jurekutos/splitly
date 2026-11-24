const filter = document.querySelector("[data-statistics-filters]");
if (filter) {
  const preset = filter.elements.preset;
  const fields = filter.querySelectorAll("[data-report-preset]");
  const update = () => {
    for (const field of fields) {
      field.hidden = field.dataset.reportPreset !== preset.value;
      const input = field.querySelector("input");
      input.disabled = field.hidden;
      input.required = !field.hidden;
    }
  };
  preset.addEventListener("change", update);
  update();
}

function renderCharts() {
  const style = getComputedStyle(document.documentElement);
  const palette = [
    style.getPropertyValue("--accent").trim(),
    "#16846b",
    "#b26b2d",
    "#8066c5",
  ];
  const categoryColors = {
    groceries: "#27896a",
    housing: "#5773cb",
    utilities: "#8a63bc",
    dining: "#b36734",
    transport: "#2583a3",
    travel: "#466db7",
    health: "#b35373",
    pets: "#a27738",
    leisure: "#6461c0",
    household: "#457a80",
    other: "#70839d",
    gifts: "#a45596",
    internet: "#2b87a4",
    phone: "#7485cc",
  };
  const text = style.getPropertyValue("--text").trim();
  const grid = style.getPropertyValue("--line").trim();

  if (typeof window.Chart === "function") {
    for (const root of document.querySelectorAll("[data-money-chart]")) {
      const config = JSON.parse(root.dataset.moneyChart);
      const format = new Intl.NumberFormat(document.documentElement.lang, {
        style: "currency",
        currency: config.currency,
      });
      const datasets = config.series.map(({ label, values }, index) => ({
        label,
        data: values.map(Number),
        borderColor: palette[index % palette.length],
        backgroundColor: config.keys
          ? config.keys.map((key) => categoryColors[key] || palette[0])
          : palette[index % palette.length],
        fill: false,
        borderDash: index ? [5, 4] : [],
        borderRadius: 4,
        pointRadius: config.labels.length > 20 ? 0 : 3,
      }));
      root.hidden = false;
      const canvas = root.querySelector("canvas");
      window.Chart.getChart(canvas)?.destroy();
      new window.Chart(canvas, {
        type: config.type,
        data: { labels: config.labels, datasets },
        options: {
          color: text,
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: "index", intersect: false },
          scales: {
            x: {
              ticks: { color: text, maxTicksLimit: 10 },
              grid: { display: false },
            },
            y: {
              beginAtZero: true,
              ticks: { color: text, callback: (value) => format.format(value) },
              grid: { color: grid },
            },
          },
          plugins: {
            legend: { display: datasets.length > 1 },
            tooltip: {
              callbacks: {
                label(context) {
                  const series = config.series[context.datasetIndex];
                  return (
                    series.label +
                    ": " +
                    format.format(series.values[context.dataIndex])
                  );
                },
              },
            },
          },
        },
      });
    }
  }
}
renderCharts();
document.addEventListener("splitly:theme", renderCharts);
