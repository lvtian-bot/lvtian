from pathlib import Path
from subprocess import check_output
src = Path('src')
baseline = check_output(['git','show','47e4943:src/components/ChatMarkdownBubble.tsx'], text=True)
(src / 'components/ChatMarkdownBubbleBaseline.tsx').write_text(baseline)
screen = src / 'screens/ChatScreen.tsx'
content = screen.read_text()
anchor = "import { ChatMarkdownBubble } from '../components/ChatMarkdownBubble';"
content = content.replace(anchor, anchor + "\nimport { ChatMarkdownBubble as BaselineMarkdown } from '../components/ChatMarkdownBubbleBaseline';")
anchor = "const isUser = item.role === 'user';"
assert content.count(anchor) == 1
content = content.replace(anchor, anchor + "\n                    const RichMarkdown = item.id === 'baseline' ? BaselineMarkdown : ChatMarkdownBubble;")
assert content.count('<ChatMarkdownBubble selectable=') == 1
screen.write_text(content.replace('<ChatMarkdownBubble selectable=', '<RichMarkdown selectable='))
Path('Fixture.jsx').write_bytes(Path('.github/diagnostics/chat-table/Fixture.jsx').read_bytes())
index = Path('index.js')
index.write_text(index.read_text().replace("import App from './App';", "import App from './Fixture';"))
