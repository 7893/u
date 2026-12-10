/**
 * Authenticated workspace DOM markup, bundled exclusively inside /u/app/workspace.js
 * so unauthenticated visitors only ever download the minimal login gate shell.
 */

export const WORKSPACE_VIEW_HTML = `
  <div id="view-ws" class="studio-wrap" hidden>

    <!-- Clean Single-Column Sheet -->
    <main class="studio-sheet">
      <section class="upload-zone" aria-label="上传与已收文件">
        <input id="file-picker" type="file" multiple hidden>

        <!-- State A: Quiet Single-Row Upload Bar -->
        <div id="drop-empty" class="drop-empty" role="button" tabindex="0" aria-label="选择或拖入文件上传">
          <div class="drop-empty-lead">
            <span class="upload-ico" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10 13.5V4"/>
                <path d="m6.5 7.5 3.5-3.5 3.5 3.5"/>
                <path d="M4 15.5h12"/>
              </svg>
            </span>
            <div class="empty-copy">
              <h2 class="empty-title">上传文件</h2>
              <p class="empty-sub">
                <span class="desktop-only">拖入文件至此，或点击右侧选择</span>
                <span class="mobile-only">点击选择文件，支持多选</span>
              </p>
            </div>
          </div>

          <span class="empty-cta">选择文件</span>
        </div>

        <!-- State B: Active Multi-File Queue -->
        <div id="drop-queue" class="drop-queue" hidden>
          <div class="queue-head">
            <div class="queue-summary">
              <h2 id="queue-title" class="queue-title">已选 0 个文件</h2>
              <span id="queue-meta" class="queue-meta">0 B</span>
            </div>
            <div class="queue-tools">
              <button id="btn-add-more" class="tool-pill" type="button">继续添加</button>
              <button id="btn-clear" class="tool-ghost" type="button">清空</button>
            </div>
          </div>

          <div id="overall-bar-wrap" class="overall-bar-wrap" hidden>
            <div id="overall-bar" class="overall-bar"></div>
          </div>

          <ul id="file-list" class="file-list" aria-label="待上传文件列表"></ul>

          <div class="queue-foot">
            <button id="btn-primary-upload" class="primary-upload-btn" type="button">开始上传</button>
          </div>
        </div>

        <p id="uppy-toast" class="uppy-toast" role="alert" hidden></p>
        <div id="receipt-root" class="receipt-root" hidden></div>
      </section>

      <section class="library-section" aria-label="共享文件库">
        <div class="library-head">
          <div class="library-title-row">
            <h2 class="pane-title">共享文件库</h2>
            <button id="btn-mobile-select" class="mobile-select-toggle" type="button" aria-pressed="false">多选</button>
          </div>
          <div id="tray-toolbar" class="tray-toolbar">
            <div class="tray-search-wrap">
              <svg class="tray-search-ico" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.6"/>
                <path d="m10.7 10.7 3 3"/>
              </svg>
              <input id="delivery-search" class="tray-search" type="search" placeholder="搜索文件" aria-label="搜索文件" autocomplete="off">
            </div>
          </div>
        </div>

        <div id="delivery-root" class="delivery-root" aria-live="polite">
          <p class="delivery-state">加载中…</p>
        </div>
      </section>
    </main>

    <!-- Mobile Floating Upload Trigger (Hidden on Desktop) -->
    <button id="mobile-upload-fab" class="mobile-upload-fab" type="button" aria-label="上传文件">
      <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M10 4.2v11.6M4.2 10h11.6"/>
      </svg>
      <span>上传</span>
    </button>

    <!-- Floating Bottom Action Bar (Only Visible When Items Selected) -->
    <div id="selection-bar" class="selection-bar is-floating is-idle" role="region" aria-label="批量操作栏" hidden>
      <div class="selection-info">
        <span id="selection-count" class="selection-count">未选文件</span>
        <span id="selection-bytes" class="selection-bytes">勾选可批量处理</span>
      </div>
      <div class="selection-actions">
        <button id="selection-clear" class="tool-ghost" type="button" disabled>取消</button>
        <button id="selection-delete" class="tool-danger" type="button" hidden disabled>删除</button>
        <button id="selection-download" class="tool-pill" type="button" disabled>下载</button>
        <button id="selection-email" class="selection-btn-primary" type="button" disabled>
          <span>发送邮件</span>
        </button>
      </div>
    </div>
  </div>
`;

export const WORKSPACE_OVERLAYS_HTML = `
<!-- Full-Window Drag-and-Drop Overlay -->
<div id="drag-veil" class="drag-veil" hidden aria-hidden="true">
  <div class="drag-veil-box">
    <div class="drag-veil-icon">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 17V4"/>
        <path d="m7 9 5-5 5 5"/>
        <path d="M19 20H5"/>
      </svg>
    </div>
    <p class="drag-veil-title">松开上传文件</p>
    <p class="drag-veil-sub">支持同时拖入多个文件</p>
  </div>
</div>

<!-- Email Composer Overlay -->
<div id="email-modal" class="pdf-modal" role="dialog" aria-modal="true" aria-labelledby="email-modal-title" hidden>
  <div class="pdf-dialog email-dialog">
    <header class="pdf-bar">
      <div class="pdf-bar-left">
        <span id="email-modal-title" class="pdf-title">发送邮件</span>
        <span id="email-source-pill" class="batch-pill is-source">准备中</span>
      </div>
      <div class="pdf-bar-tools">
        <button id="email-regenerate" class="pdf-tool-pill" type="button" title="重新生成标题与正文">重新生成</button>
        <button id="email-close" class="pdf-tool-btn is-close" type="button" title="关闭 (Esc)" aria-label="关闭邮件弹窗">✕</button>
      </div>
    </header>

    <div class="email-body">
      <div id="email-chips" class="email-chips" aria-label="已选附件列表"></div>
      <div id="email-status-bar" class="email-status-bar">正在准备…</div>

      <div class="email-field">
        <label class="email-label" for="email-to">
          <span>收件人（选填）</span>
        </label>
        <input id="email-to" class="email-input" type="text" placeholder="name@company.com" autocomplete="off">
      </div>

      <div class="email-field">
        <label class="email-label" for="email-subject">
          <span>主题</span>
        </label>
        <input id="email-subject" class="email-input" type="text" placeholder="邮件主题" autocomplete="off">
      </div>

      <div class="email-field">
        <label class="email-label" for="email-content">
          <span>正文</span>
        </label>
        <textarea id="email-content" class="email-textarea" placeholder="邮件正文"></textarea>
      </div>
    </div>

    <footer class="email-footer">
      <div class="email-footer-secondary">
        <button id="email-copy-btn" class="pdf-tool-pill" type="button">复制文案</button>
        <button id="email-mailto-btn" class="pdf-tool-pill" type="button" title="调起默认邮箱">默认邮箱</button>
        <button id="email-eml-btn" class="pdf-tool-pill" type="button" hidden>下载 .eml</button>
      </div>
      <div class="email-footer-primary">
        <button id="email-primary-btn" class="selection-btn-primary" type="button">准备中…</button>
      </div>
    </footer>
  </div>
</div>

<!-- In-Page PDF Reader Modal (Self-Hosted PDF.js) -->
<div id="pdf-modal" class="pdf-modal" role="dialog" aria-modal="true" aria-labelledby="pdf-title" hidden>
  <div class="pdf-dialog">
    <header class="pdf-bar">
      <div class="pdf-bar-left">
        <span id="pdf-title" class="pdf-title">文档预览</span>
        <div id="pdf-page-ind" class="pdf-page-jump" title="输入页码回车直达">
          <input id="pdf-page-input" class="pdf-page-input" type="text" inputmode="numeric" value="1" aria-label="当前页码" autocomplete="off">
          <span id="pdf-page-total" class="pdf-page-total">/ —</span>
        </div>
      </div>
      <div class="pdf-bar-tools">
        <button id="pdf-thumbs-toggle" class="pdf-tool-btn" type="button" title="页面缩略图 (T)" aria-label="切换页面缩略图" aria-pressed="false" hidden>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="1.6"/>
            <path d="M6 2.5v11"/>
          </svg>
        </button>
        <span id="pdf-thumbs-sep" class="pdf-bar-sep" aria-hidden="true" hidden></span>
        <button id="pdf-prev" class="pdf-tool-btn" type="button" title="上一页 (←)" aria-label="上一页">‹</button>
        <button id="pdf-next" class="pdf-tool-btn" type="button" title="下一页 (→)" aria-label="下一页">›</button>
        <span class="pdf-bar-sep" aria-hidden="true"></span>
        <button id="pdf-zoom-out" class="pdf-tool-btn" type="button" title="缩小 (-)" aria-label="缩小">−</button>
        <button id="pdf-zoom-ind" class="pdf-zoom-ind" type="button" title="点击复位 100%" aria-label="复位缩放">100%</button>
        <button id="pdf-zoom-in" class="pdf-tool-btn" type="button" title="放大 (+)" aria-label="放大">+</button>
        <span class="pdf-bar-sep" aria-hidden="true"></span>
        <button id="pdf-find-toggle" class="pdf-tool-btn" type="button" title="文档内搜索 (Ctrl+F)" aria-label="文档内搜索">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5"/>
            <path d="m10.5 10.5 3 3"/>
          </svg>
        </button>
        <button id="pdf-fullscreen" class="pdf-tool-btn" type="button" title="全屏切换 (F)" aria-label="全屏切换" aria-pressed="false">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>
          </svg>
        </button>
        <span class="pdf-bar-sep" aria-hidden="true"></span>
        <a id="pdf-ext-link" class="pdf-tool-pill" href="#" target="_blank" rel="noopener noreferrer" title="在新标签打开">新标签</a>
        <a id="pdf-dl-link" class="pdf-tool-pill is-primary" href="#" download>下载</a>
        <button id="pdf-mobile-more" class="pdf-tool-btn pdf-mobile-more" type="button" title="更多阅读选项" aria-label="更多阅读选项" aria-haspopup="dialog">
          <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
            <circle cx="3.2" cy="8" r="1.35"/>
            <circle cx="8" cy="8" r="1.35"/>
            <circle cx="12.8" cy="8" r="1.35"/>
          </svg>
        </button>
        <button id="pdf-close" class="pdf-tool-btn is-close" type="button" title="关闭 (Esc)" aria-label="关闭预览">✕</button>
      </div>
    </header>
    <div id="pdf-find-bar" class="pdf-find-bar" hidden>
      <svg class="pdf-find-ico" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5"/>
        <path d="m10.5 10.5 3 3"/>
      </svg>
      <input id="pdf-find-input" class="pdf-find-input" type="search" placeholder="搜索文档内容…" aria-label="搜索文档内容" autocomplete="off">
      <span id="pdf-find-count" class="pdf-find-count"></span>
      <button id="pdf-find-prev" class="pdf-tool-btn" type="button" title="上一个 (Shift+Enter)" aria-label="上一个匹配">↑</button>
      <button id="pdf-find-next" class="pdf-tool-btn" type="button" title="下一个 (Enter)" aria-label="下一个匹配">↓</button>
      <button id="pdf-find-close" class="pdf-tool-btn is-close" type="button" title="关闭搜索 (Esc)" aria-label="关闭搜索">✕</button>
    </div>
    <div class="pdf-workspace">
      <aside id="pdf-thumbs-panel" class="pdf-thumbs-panel" aria-label="页面缩略图" hidden>
        <div id="pdf-thumbs-list" class="pdf-thumbs-list"></div>
      </aside>
      <div id="pdf-stage" class="pdf-stage">
        <div id="pdf-status" class="pdf-status">
          <p id="pdf-status-text" class="pdf-status-text" role="status">正在加载文档…</p>
          <div class="pdf-progress-track">
            <div id="pdf-progress-bar" class="pdf-progress-bar"></div>
          </div>
          <button id="pdf-load-retry" class="pdf-retry-btn" type="button" hidden>重试预览</button>
        </div>
        <div id="pdf-pages" class="pdf-pages"></div>
      </div>
    </div>
    <div id="pdf-mobile-dock" class="pdf-mobile-dock" role="toolbar" aria-label="移动端文档控制">
      <button id="pdf-mobile-prev" class="pdf-mobile-dock-btn" type="button" aria-label="上一页">‹</button>
      <div class="pdf-mobile-page-pill" title="点击输入页码">
        <input id="pdf-mobile-page-input" class="pdf-mobile-page-input" type="text" inputmode="numeric" value="1" aria-label="当前页码" autocomplete="off">
        <span id="pdf-mobile-page-total" class="pdf-mobile-page-total">/ —</span>
      </div>
      <button id="pdf-mobile-next" class="pdf-mobile-dock-btn" type="button" aria-label="下一页">›</button>
      <span class="pdf-mobile-dock-sep" aria-hidden="true"></span>
      <button id="pdf-mobile-find" class="pdf-mobile-dock-btn" type="button" aria-label="文档内搜索">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5"/>
          <path d="m10.5 10.5 3 3"/>
        </svg>
      </button>
      <button id="pdf-mobile-thumbs" class="pdf-mobile-dock-btn" type="button" aria-label="页面缩略图" aria-pressed="false" hidden>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="1.6"/>
          <path d="M6 2.5v11"/>
        </svg>
      </button>
    </div>
  </div>
</div>

<!-- Multi-Format In-Page Viewer Modal -->
<div id="media-modal" class="pdf-modal media-modal" role="dialog" aria-modal="true" aria-labelledby="media-title" hidden>
  <div class="pdf-dialog media-dialog">
    <header class="pdf-bar">
      <div class="pdf-bar-left">
        <span id="media-title" class="pdf-title">文件预览</span>
      </div>
      <div class="pdf-bar-tools">
        <button id="media-fullscreen" class="pdf-tool-btn" type="button" title="全屏切换" aria-label="全屏切换" aria-pressed="false">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>
          </svg>
        </button>
        <a id="media-ext-link" class="pdf-tool-pill" href="#" target="_blank" rel="noopener noreferrer" title="在新标签打开">新标签</a>
        <a id="media-dl-link" class="pdf-tool-pill is-primary" href="#" download>下载</a>
        <button id="media-close" class="pdf-tool-btn is-close" type="button" title="关闭 (Esc)" aria-label="关闭预览">✕</button>
      </div>
    </header>
    <div id="media-stage" class="pdf-stage media-stage"></div>
  </div>
</div>
`;
