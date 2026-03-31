import express from 'express'
import * as cheerio from 'cheerio'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = 3000

// 缓存：避免频繁请求 GitHub
const cache = new Map()
const CACHE_TTL = 5 * 60 * 1000 // 5 分钟

// enrichment 缓存（topics/license/issues/pushed_at），1 小时
const enrichCache = new Map()
const ENRICH_TTL = 60 * 60 * 1000

const GITHUB_TOKEN = process.env.GITHUB_TOKEN

async function enrichRepo(owner, repo) {
  const key = `${owner}/${repo}`
  const cached = enrichCache.get(key)
  if (cached && Date.now() - cached.time < ENRICH_TTL) return cached.data

  try {
    const headers = { 'User-Agent': 'github-trending-app' }
    if (GITHUB_TOKEN) headers['Authorization'] = `Bearer ${GITHUB_TOKEN}`

    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers })
    if (!res.ok) return null

    const json = await res.json()
    const data = {
      topics: json.topics || [],
      license: json.license?.spdx_id || null,
      openIssues: json.open_issues_count ?? null,
      pushedAt: json.pushed_at || null,
    }
    enrichCache.set(key, { data, time: Date.now() })
    return data
  } catch {
    return null
  }
}

// 批量翻译（Google 免费接口，无需 Key）
async function translateBatch(texts) {
  const toTranslate = texts.filter(t => t && t.trim())
  if (!toTranslate.length) return texts

  try {
    const query = toTranslate.join('\n')
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(query)}`
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    })
    const json = await res.json()
    // 返回格式: [[["译文","原文"],...]]
    const translated = json[0].map(item => item[0]).join('')
    const lines = translated.split('\n')

    // 将翻译结果映射回原数组（空描述保持空）
    let idx = 0
    return texts.map(t => {
      if (!t || !t.trim()) return t
      return lines[idx++] || t
    })
  } catch {
    return texts // 翻译失败返回原文
  }
}

app.use(express.static(join(__dirname, 'public')))

app.get('/api/trending', async (req, res) => {
  const since = req.query.since || 'daily'
  const language = req.query.language || ''
  const languageEncoded = language ? encodeURIComponent(language) : ''
  const cacheKey = `${since}-${languageEncoded || 'all'}`

  // 命中缓存
  const cached = cache.get(cacheKey)
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return res.json(cached.data)
  }

  try {
    const url = `https://github.com/trending/${languageEncoded}?since=${since}`
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      }
    })

    if (!response.ok) throw new Error(`GitHub returned ${response.status}`)

    const html = await response.text()
    const $ = cheerio.load(html)
    const repos = []

    $('article.Box-row').each((i, el) => {
      const $el = $(el)

      // 仓库名
      const fullName = $el.find('h2 a').attr('href')?.replace(/^\//, '') || ''
      const [owner, repo] = fullName.split('/')

      // 描述
      const description = $el.find('p').first().text().trim() || ''

      // 编程语言
      const language = $el.find('[itemprop="programmingLanguage"]').text().trim() || ''

      // 语言颜色
      const langColor = $el.find('.repo-language-color').attr('style')?.match(/background-color:\s*(#\w+|[a-z]+)/)?.[1] || '#858585'

      // 总 star 数
      const starsText = $el.find('a[href$="/stargazers"]').text().trim().replace(/,/g, '') || '0'
      const stars = parseInt(starsText) || 0

      // 今日/本周/本月新增 star
      const starsAddedText = $el.find('.float-sm-right').text().trim() || ''
      const starsAdded = starsAddedText.match(/[\d,]+/)?.[0]?.replace(/,/g, '') || '0'

      // forks
      const forksText = $el.find('a[href$="/forks"]').text().trim().replace(/,/g, '') || '0'
      const forks = parseInt(forksText) || 0

      // contributors 头像
      const contributors = []
      $el.find('a[data-hovercard-type="user"] img').each((_, img) => {
        contributors.push($(img).attr('src') || '')
      })

      if (owner && repo) {
        repos.push({
          rank: i + 1,
          owner,
          repo,
          fullName: `${owner}/${repo}`,
          url: `https://github.com/${owner}/${repo}`,
          description,
          language,
          langColor,
          stars,
          starsFormatted: stars.toLocaleString(),
          starsAdded: parseInt(starsAdded).toLocaleString(),
          forks,
          forksFormatted: forks.toLocaleString(),
          contributors: contributors.slice(0, 5),
        })
      }
    })

    // 批量翻译描述
    const descriptions = repos.map(r => r.description)
    const translated = await translateBatch(descriptions)
    repos.forEach((r, i) => { r.description = translated[i] })

    // 并发补充 GitHub API 数据
    const enriched = await Promise.allSettled(repos.map(r => enrichRepo(r.owner, r.repo)))
    repos.forEach((r, i) => {
      const result = enriched[i]
      if (result.status === 'fulfilled' && result.value) {
        Object.assign(r, result.value)
      }
    })

    const data = { repos, since, language, updatedAt: new Date().toISOString() }
    cache.set(cacheKey, { data, time: Date.now() })
    res.json(data)

  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})


app.listen(PORT, () => {
  console.log(`GitHub Trending 运行在 http://localhost:${PORT}`)
})
