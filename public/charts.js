for (const filter of document.querySelectorAll("[data-statistics-filters]")) {
  const preset = filter.elements.preset;
  const fields = filter.querySelectorAll("[data-report-preset]");
  const update = () => {
    for (const field of fields) {
      field.hidden = field.dataset.reportPreset !== preset.value;
      const input = field.querySelector("input");
      if (field.dataset.reportPreset === "year") {
        field.querySelector("select").disabled = field.hidden;
        continue;
      }
      window.splitlyDatePicker.setMode(input, {
        enabled: !field.hidden,
        required: true,
      });
    }
  };
  let submitting = false;
  const apply = () => {
    if (submitting || !filter.checkValidity()) return;
    filter.requestSubmit();
  };
  filter.addEventListener("change", ({ target }) => {
    if (target.form !== filter || !target.name) return;
    if (target === preset) {
      update();
      if (preset.value === "custom" && !filter.elements.from.value)
        window.splitlyDatePicker.control(filter.elements.from).focus();
    }
    apply();
  });
  filter.addEventListener("submit", (event) => {
    if (submitting) event.preventDefault();
    else submitting = true;
  });
  window.addEventListener("pageshow", () => {
    submitting = false;
    update();
  });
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
      pointHitRadius: 9,
    }));
    const canvas = root.querySelector("canvas");
    const horizontal = config.horizontal;
    root.hidden = false;
    root.classList.toggle(
      "category-chart-long",
      horizontal && config.labels.length > 8,
    );
    if (horizontal)
      root.style.setProperty("--chart-rows", config.labels.length);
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
    const linkAt = (event, chart) => {
      if (!config.links) return null;
      const [point] = chart.getElementsAtEventForMode(
        event,
        "nearest",
        { intersect: true },
        false,
      );
      return point && config.links[point.datasetIndex]?.[point.index];
    };
    const chart = new window.Chart(canvas, {
      type: config.type,
      data: { labels: config.labels, datasets },
      options: {
        color: color("--text"),
        font: { family: "Inter, system-ui, sans-serif", size: 13 },
        responsive: true,
        onHover: (event, _active, chart) => {
          if (config.links)
            canvas.style.cursor = linkAt(event, chart) ? "pointer" : "";
        },
        onClick: (event, _active, chart) => {
          const href = linkAt(event, chart);
          if (href) location.assign(href);
        },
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
              title: (items) =>
                config.points?.[items[0].dataIndex]?.detail ??
                config.details?.[items[0].dataIndex] ??
                items[0].label,
              afterLabel: ({ dataIndex }) =>
                config.points
                  ? config.countLabel +
                    " · " +
                    new Intl.NumberFormat(lang).format(
                      config.points[dataIndex].count,
                    )
                  : undefined,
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
    if (config.points)
      bindChartKeyboard(chart, canvas, root, config, format, lang);
  }
}

function bindChartKeyboard(chart, canvas, root, config, format, lang) {
  const announcement = root.querySelector("[data-chart-announcement]");
  const number = new Intl.NumberFormat(lang);
  let index = 0;
  function showPoint() {
    const active = [{ datasetIndex: 0, index }];
    const element = chart.getDatasetMeta(0).data[index];
    chart.setActiveElements(active);
    chart.tooltip.setActiveElements(active, element.getCenterPoint());
    chart.update("none");
    const { detail, count } = config.points[index];
    announcement.textContent = [
      detail,
      format.format(config.series[0].values[index]),
      config.countLabel + " " + number.format(count),
    ].join(" · ");
  }
  canvas.onfocus = showPoint;
  canvas.onkeydown = (event) => {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const end = config.points.length - 1;
    if (event.key === "Home") index = 0;
    if (event.key === "End") index = end;
    if (event.key === "ArrowLeft") index = Math.max(0, index - 1);
    if (event.key === "ArrowRight") index = Math.min(end, index + 1);
    showPoint();
  };
  canvas.onblur = () => {
    chart.setActiveElements([]);
    chart.tooltip.setActiveElements([], { x: 0, y: 0 });
    chart.update("none");
    announcement.textContent = "";
  };
}

renderCharts();
document.addEventListener("splitly:theme", renderCharts);
