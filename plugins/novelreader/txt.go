package novelreader

import (
	"regexp"
	"strings"
)

type txtChapter struct {
	Title string `json:"title"`
	Start int    `json:"-"`
	End   int    `json:"-"`
}

var txtHeading = regexp.MustCompile(`^\s*(?:\[[0-9]+\]\s*)?(?:第\s*[0-9零〇一二三四五六七八九十百千两]+\s*[章节回卷部](?:[\s：:、.．]|$)|(?:序章|楔子|番外)(?:[\s：:一二三四五六七八九十0-9（(]|$)).*$`)

func splitTXT(text string) []txtChapter {
	lines := strings.SplitAfter(text, "\n")
	chapters := []txtChapter{}
	offset := 0
	for _, line := range lines {
		title := strings.TrimSpace(strings.TrimPrefix(line, "\ufeff"))
		if len([]rune(title)) <= 80 && txtHeading.MatchString(title) {
			if len(chapters) > 0 {
				chapters[len(chapters)-1].End = offset
			}
			chapters = append(chapters, txtChapter{Title: title, Start: offset})
		}
		offset += len(line)
	}
	if len(chapters) > 0 {
		chapters[len(chapters)-1].End = len(text)
		if chapters[0].Start > 0 && strings.TrimSpace(text[:chapters[0].Start]) != "" {
			chapters = append([]txtChapter{{Title: "简介", Start: 0, End: chapters[0].Start}}, chapters...)
		}
	} else if strings.TrimSpace(text) != "" {
		chapters = []txtChapter{{Title: "全文", Start: 0, End: len(text)}}
	}
	return chapters
}
