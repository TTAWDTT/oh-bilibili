{
  const preference = localStorage.getItem('oh-bilibili:theme')
  document.documentElement.dataset.theme =
    preference === 'light' || preference === 'dark'
      ? preference
      : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}
