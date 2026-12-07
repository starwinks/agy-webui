(() => {
  try {
    const saved = localStorage.getItem('agyWebui.theme');
    const light = matchMedia('(prefers-color-scheme: light)').matches;
    document.documentElement.dataset.theme = saved || (light ? 'light' : 'dark');
  } catch {
    document.documentElement.dataset.theme = 'dark';
  }
})();
