const FENCED_BLOCK = /^ {0,3}(`{3,}|~{3,})[^\n]*\n?[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g

// Review text quotes the code under review (a Dockerfile, a CI config, a suggestion block), so code is never checked as prose.
export const withoutCode = (text: string) => text.replace(FENCED_BLOCK, ' ').replace(CODE_SPAN, ' ')
