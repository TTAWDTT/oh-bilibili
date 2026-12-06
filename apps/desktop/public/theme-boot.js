{
  let preference = null
  try {
    preference = localStorage.getItem('oh-bilibili:theme')
  } catch {}
  document.documentElement.dataset.theme =
    preference === 'light' || preference === 'dark'
      ? preference
      : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}
