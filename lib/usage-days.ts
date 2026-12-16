// The viewer chooses the calendar window, even if the server is a day ahead.
export function rangeDays(range: number, today = new Date()) {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return Array.from({ length: range }, (_, index) => {
    const day = new Date(end);
    day.setDate(end.getDate() - range + index + 1);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  });
}

export function settingsWindow() {
  const days = rangeDays(30);
  return { start: days[0], end: days[days.length - 1] };
}
