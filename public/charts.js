for (const filter of document.querySelectorAll("[data-statistics-filters]")) {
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
  if (typeof window.Chart !== "function") return;
  const { lang } = document.documentElement;
  const style = getComputedStyle(document.documentElement);
  const color = (token) => style.getPropertyValue(token).trim();
  const palette = [
    "--chart-primary",
    "--chart-secondary",
    "--chart-tertiary",
  ].map(color);
  for (const root of document.querySelectorAll("[data-money-chart]")) {
    const config = JSON.parse(root.dataset.moneyChart);
    const format = new Intl.NumberFormat(lang, {
      style: "currency",
      currency: config.currency,
    });
    const axisFormat = new Intl.NumberFormat(lang, {
      style: "currency",
      currency: config.currency,
      notation: "compact",
      maximumFractionDigits: 1,
    });
    const datasets = config.series.map(({ label, values }, index) => ({
      label,
      data: values.map(Number),
      borderColor: palette[index % palette.length],
      backgroundColor: palette[index % palette.length],
      borderWidth: config.type === "line" ? 2.5 : 0,
      fill: false,
      borderDash: index ? [5, 4] : [],
      borderRadius: 5,
      maxBarThickness: 42,
      pointRadius: config.labels.length > 20 ? 0 : 3,
      pointHoverRadius: 5,
    }));
    const canvas = root.querySelector("canvas");
    const horizontal = config.horizontal;
    root.hidden = false;
    root.classList.toggle(
      "category-chart-long",
      horizontal && config.labels.length > 8,
    );
    window.Chart.getChart(canvas)?.destroy();
    const categories = {
      ticks: {
        color: color("--muted"),
        font: { size: 12 },
        padding: 6,
        maxRotation: 0,
        autoSkip: !horizontal,
        ...(horizontal ? {} : { maxTicksLimit: 7 }),
      },
      grid: { display: false },
      border: { display: false },
    };
    const monetary = {
      beginAtZero: true,
      ticks: {
        color: color("--muted"),
        font: { size: 12 },
        padding: 6,
        maxTicksLimit: 6,
        callback: (value) => axisFormat.format(value),
      },
      grid: { color: color("--chart-grid") },
      border: { display: false },
    };
    new window.Chart(canvas, {
      type: config.type,
      data: { labels: config.labels, datasets },
      options: {
        color: color("--text"),
        font: { family: "Inter, system-ui, sans-serif", size: 13 },
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        indexAxis: horizontal ? "y" : "x",
        layout: { padding: { top: 6, right: 8 } },
        interaction: {
          mode: "index",
          axis: horizontal ? "y" : "x",
          intersect: false,
        },
        scales: {
          x: horizontal ? monetary : categories,
          y: horizontal ? categories : monetary,
        },
        plugins: {
          legend: {
            display: datasets.length > 1,
            labels: { usePointStyle: true, boxWidth: 8, padding: 16 },
          },
          tooltip: {
            padding: 10,
            backgroundColor: color("--chart-tooltip"),
            titleColor: "#fff",
            bodyColor: "#eef4ff",
            callbacks: {
              label(context) {
                const series = config.series[context.datasetIndex];
                return (
                  series.label +
                  " · " +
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
renderCharts();
document.addEventListener("splitly:theme", renderCharts);
