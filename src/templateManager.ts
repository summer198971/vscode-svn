import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

/**
 * WebView 模板管理器
 * 负责加载和处理 HTML 模板文件
 */
export class TemplateManager {
    private readonly extensionUri: vscode.Uri;
    private readonly templatesPath: string;

    constructor(extensionUri: vscode.Uri) {
        this.extensionUri = extensionUri;
        
        this.templatesPath = path.join(extensionUri.fsPath, 'out', 'templates');
    }

    /**
     * 加载并处理模板文件
     * @param templateName 模板名称（不含扩展名）
     * @param webview WebView 实例
     * @param variables 模板变量
     * @returns 处理后的 HTML 字符串
     */
    public async loadTemplate(
        templateName: string, 
        webview: vscode.Webview, 
        variables: Record<string, string> = {}
    ): Promise<string> {
        try {
            // 读取 HTML 模板
            const htmlPath = path.join(this.templatesPath, `${templateName}.html`);
            let htmlContent = await this.readFile(htmlPath);

            // 处理资源 URI
            const cssUri = webview.asWebviewUri(
                vscode.Uri.file(path.join(this.templatesPath, `${templateName}.css`))
            );
            const jsUri = webview.asWebviewUri(
                vscode.Uri.file(path.join(this.templatesPath, `${templateName}.js`))
            );

            // 替换资源路径
            htmlContent = htmlContent
                .replace('{{STYLE_URI}}', cssUri.toString())
                .replace('{{SCRIPT_URI}}', jsUri.toString());

            return htmlContent.replace(/{{([A-Z_]+)}}/g,(token,key)=>variables[key] ?? token);
        } catch (error) {
            console.error(`加载模板失败: ${templateName}`, error);
            throw new Error(`模板加载失败: ${error}`);
        }
    }

    /**
     * 加载内联模板（CSS 和 JS 内嵌在 HTML 中）
     * @param templateName 模板名称
     * @param variables 模板变量
     * @returns 处理后的 HTML 字符串
     */
    public async loadInlineTemplate(
        templateName: string,
        variables: Record<string, string> = {}
    ): Promise<string> {
        try {
            // 读取各个文件
            const htmlPath = path.join(this.templatesPath, `${templateName}.html`);
            const cssPath = path.join(this.templatesPath, `${templateName}.css`);
            const jsPath = path.join(this.templatesPath, `${templateName}.js`);

            const [htmlContent, cssContent, jsContent] = await Promise.all([
                this.readFile(htmlPath),
                this.readFile(cssPath),
                this.readFile(jsPath)
            ]);

            // 构建完整的 HTML
            let fullHtml = htmlContent
                .replace('<link rel="stylesheet" href="{{STYLE_URI}}">', () => `<style>${cssContent}</style>`)
                .replace('<script src="{{SCRIPT_URI}}"></script>', () => `<script>${jsContent}</script>`);

            return fullHtml.replace(/{{([A-Z_]+)}}/g,(token,key)=>variables[key] ?? token);
        } catch (error) {
            console.error(`加载内联模板失败: ${templateName}`, error);
            throw new Error(`内联模板加载失败: ${error}`);
        }
    }

    /**
     * 检查模板文件是否存在
     * @param templateName 模板名称
     * @returns 是否存在完整的模板文件集
     */
    public templateExists(templateName: string): boolean {
        const htmlPath = path.join(this.templatesPath, `${templateName}.html`);
        const cssPath = path.join(this.templatesPath, `${templateName}.css`);
        const jsPath = path.join(this.templatesPath, `${templateName}.js`);

        return fs.existsSync(htmlPath) && fs.existsSync(cssPath) && fs.existsSync(jsPath);
    }

    /**
     * 获取可用的模板列表
     * @returns 模板名称数组
     */
    public getAvailableTemplates(): string[] {
        try {
            const files = fs.readdirSync(this.templatesPath);
            const htmlFiles = files.filter(file => file.endsWith('.html'));
            
            return htmlFiles
                .map(file => path.basename(file, '.html'))
                .filter(name => this.templateExists(name));
        } catch (error) {
            console.error('获取模板列表失败:', error);
            return [];
        }
    }

    /**
     * 读取文件内容
     * @param filePath 文件路径
     * @returns 文件内容
     */
    private async readFile(filePath: string): Promise<string> {
        return new Promise((resolve, reject) => {
            fs.readFile(filePath, 'utf8', (err, data) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(data);
                }
            });
        });
    }

    /**
     * 创建 CSP（内容安全策略）字符串
     * @param allowInlineStyles 是否允许内联样式
     * @param allowInlineScripts 是否允许内联脚本
     * @returns CSP 字符串
     */
    public static createCSP(allowInlineStyles = true, allowInlineScripts = true): string {
        const stylesSrc = allowInlineStyles ? "'unsafe-inline'" : "'self'";
        const scriptsSrc = allowInlineScripts ? "'unsafe-inline'" : "'self'";
        
        return `default-src 'none'; style-src ${stylesSrc}; script-src ${scriptsSrc}; img-src 'self' data:;`;
    }
}

export function escapeHtml(value:string) {
    return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
