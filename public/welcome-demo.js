const demo = document.querySelector("[data-welcome-demo]");
if (demo) {
  const fields = demo.querySelector("[data-demo-fields]");
  const amount = demo.querySelector("[data-demo-amount]");
  const payer = demo.querySelector("[data-demo-payer]");
  const percentage = demo.querySelector("[data-demo-percentage]");
  const percent = demo.querySelector("[data-demo-percent]");
  const shareAna = demo.querySelector('[data-demo-share="ana"]');
  const shareVid = demo.querySelector('[data-demo-share="vid"]');
  const direction = demo.querySelector("[data-demo-direction]");
  const balance = demo.querySelector("[data-demo-balance]");
  const currency = new Intl.NumberFormat(document.documentElement.lang, {
    style: "currency",
    currency: "EUR",
  });
  const display = (cents) => currency.format(Number(cents) / 100);

  function hundredths(value, maxDigits) {
    const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(value.trim());
    if (!match || match[1].length > maxDigits) return null;
    return BigInt(match[1] + (match[2] ?? "").padEnd(2, "0"));
  }

  function validation(input, message) {
    const error = demo.querySelector("#" + input.id + "-error");
    error.hidden = !message;
    error.textContent = message ?? "";
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }

  function update() {
    const isPercent =
      fields.querySelector('input[name="welcome-split"]:checked').value ===
      "percent";
    percentage.hidden = !isPercent;
    percent.disabled = !isPercent;
    const total = hundredths(amount.value, 6);
    const basisPoints = isPercent ? hundredths(percent.value, 3) : 5000n;
    const validAmount = total !== null && total > 0n;
    const validPercent = basisPoints !== null && basisPoints <= 10000n;
    validation(amount, validAmount ? null : demo.dataset.amountError);
    validation(percent, validPercent ? null : demo.dataset.percentError);
    if (!validAmount || !validPercent) {
      shareAna.textContent = shareVid.textContent = "—";
      direction.textContent = demo.dataset.noResult;
      balance.textContent = "";
      return;
    }

    // Round to the nearest cent. Half-cent ties go to Ana, and Vid gets the exact remainder.
    const ana = (total * basisPoints + 5000n) / 10000n;
    const vid = total - ana;
    const anaPaid = payer.value === "ana";
    const owed = anaPaid ? vid : ana;
    shareAna.textContent = display(ana);
    shareVid.textContent = display(vid);
    direction.textContent =
      owed === 0n
        ? demo.dataset.balanced
        : anaPaid
          ? demo.dataset.vidOwes
          : demo.dataset.anaOwes;
    balance.textContent = display(owed);
  }

  fields.disabled = false;
  fields.addEventListener("input", update);
  fields.addEventListener("change", update);
  update();
}
