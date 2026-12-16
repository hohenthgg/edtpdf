# Natural PDF Studio

Editor de PDF que roda inteiro no navegador, pensado para ser o mais simples possível: **clique no texto e edite**, como num editor de texto.

## Como usar

1. **Abra um PDF**: arraste o arquivo para a janela ou use *Abrir → PDF*.
2. **Clique em qualquer texto** para editar ali mesmo. O bloco inteiro (os parágrafos seguidos da mesma coluna) vira editável com a mesma fonte, tamanho, cor e espaçamento; o cursor fica onde você clicou.
3. **Selecione e digite por cima**, ou aperte *Delete* para apagar. A seleção pode atravessar vários parágrafos.
4. Enquanto edita, aparece uma barra de formatação (fonte, tamanho, negrito, itálico, sublinhado, cor e alinhamento) e o botão **Restaurar original**, que desfaz as edições daquele bloco.
5. **Imagens e desenhos do PDF**: passe o mouse sobre uma figura (aparece um contorno tracejado) e clique. Ela vira uma imagem solta, que dá para **arrastar, redimensionar e girar** (pela alça redonda acima dela, com Shift para ir de 15 em 15°, ou pelo botão **Girar**, de 90 em 90°). O lugar original fica vazio.
6. **Baixar → PDF** gera o arquivo final, **com texto de verdade** (selecionável, pesquisável e legível por outros programas e IAs). Também dá para baixar uma página HTML ou o projeto editável (.json).

Outros recursos: inserir caixas de texto, imagens, áreas de cobertura e realces (todos podem ser girados); reorganizar, duplicar e excluir páginas; criar um documento A4 em branco; desfazer com Ctrl+Z; zoom com Ctrl + rolagem (clicar na porcentagem ajusta à largura). A sessão fica salva no navegador.

## No celular

O editor se adapta a telas pequenas (testado no tamanho de um Samsung Galaxy A5: 360 × 640, Chrome e Samsung Internet):

- A página abre **ajustada à largura da tela**. Para aproximar ou afastar, **pince com dois dedos** ou use − e +; tocar na porcentagem volta a ajustar à largura (e o ajuste acompanha quando o celular é girado).
- As ferramentas (**Texto, Imagem, Cobrir, Realce**) ficam numa barra embaixo, ao alcance do polegar. O botão da esquerda mostra a página atual (por exemplo, *3/58*) e abre a **gaveta de páginas**, com as miniaturas e as ações de página.
- **Toque num texto** para editar. Se a letra estiver pequena demais na tela, a página se aproxima sozinha até ficar legível. A barra de formatação fica logo acima do teclado; **Pronto** encerra a edição.
- **Imagens, caixas e figuras**: o primeiro toque seleciona (passar o dedo por cima continua rolando a página); depois de selecionada, arraste com o dedo. As alças de redimensionar e girar ficam maiores no toque.
- Para economizar memória, as páginas longe da tela são liberadas e redesenhadas quando voltam a aparecer.
- *Baixar → PDF* salva o arquivo na pasta de downloads do aparelho.

## Como abrir no Windows

A forma recomendada é executar:

```text
iniciar-windows.bat
```

O arquivo abre um servidor local na porta 4173 e tenta abrir o navegador automaticamente.

Também é possível abrir o `index.html` diretamente, mas alguns navegadores bloqueiam o carregamento do mecanismo de PDF quando o projeto é aberto por `file://`. Por isso, use o servidor local ou publique o projeto.

## Como abrir no macOS ou Linux

No terminal, dentro da pasta:

```bash
chmod +x iniciar.sh
./iniciar.sh
```

Ou:

```bash
python3 -m http.server 4173
```

Depois abra `http://localhost:4173`.

## Publicação no GitHub Pages

O projeto é totalmente estático e já vem pronto para o GitHub Pages, publicado direto da branch:

1. Envie **o conteúdo desta pasta para a raiz** da branch `main` (o `index.html` deve ficar na raiz, não dentro de uma subpasta).
2. Em **Settings → Pages → Build and deployment → Source**, escolha **Deploy from a branch**, branch `main`, pasta `/ (root)`.
3. A cada push na `main`, o GitHub publica o site em `https://SEU-USUARIO.github.io/NOME-DO-REPOSITORIO/`.

Todos os caminhos do projeto são relativos, então ele funciona tanto em `usuario.github.io` quanto em `usuario.github.io/repositorio/` sem nenhum ajuste. O arquivo `.nojekyll` incluído impede que o GitHub processe o site com Jekyll.

## Funcionamento da edição de PDFs existentes

Um PDF não funciona internamente como um documento Word: o texto pode estar fragmentado em centenas de pedaços posicionados, com fontes incorporadas. Por isso, o editor usa uma abordagem visual, parecida com a dos editores de PDF comerciais (Acrobat, Sejda, PDF Expert), e soma a ela a paginação de um editor de texto:

1. o PDF é desenhado como imagem de fundo e o texto extraído forma uma camada selecionável por cima;
2. ao clicar num texto, o editor reconstrói o **bloco**: agrupa os pedaços em linhas, as linhas em parágrafos (pela medida real das palavras, pela pontuação e pelo espaçamento) e os parágrafos seguidos da mesma coluna num só bloco editável, com negrito, itálico, recuos e cores de cada parágrafo;
3. o texto original do bloco sai da imagem (a área apagada acompanha a tinta real, com acentos e descendentes) e a caixa editável ocupa exatamente o lugar dele;
4. ao editar, as linhas quebram sozinhas e o resto da página desce ou sobe junto.

### Paginação

- O que passar do fim da folha **desce para o topo da página seguinte**, aproveitando o espaço livre dela; o conteúdo daquela página desce também, e assim por diante até uma página com espaço sobrando.
- Ao apagar texto, as linhas da página seguinte **sobem** para preencher o espaço.
- **Cabeçalhos e rodapés** (texto dentro das margens, como o número da página) ficam fixos em cada página.
- Um título não fica sozinho no fim de uma página: vai junto com o texto que ele abre.
- Se a página seguinte começa uma **seção nova** (um título grande no topo), o texto não invade a seção: entra uma página nova entre as duas, com o mesmo cabeçalho e rodapé (sem o número de página).
- Dentro de uma **tabela**, a célula editada usa a largura entre as bordas, ocupa primeiro o espaço livre da linha e depois faz a **linha inteira da tabela** crescer: as outras colunas e tudo o que vem abaixo descem juntos, com as bordas acompanhando.

### Fontes

Para o texto editado sair igual ao original em qualquer computador, o editor inclui cópias de Noto Serif, Noto Serif Display, Inter e DejaVu Sans/Serif (`vendor/fonts`, licenças em `vendor/licenses`), que só são baixadas quando usadas. Para outras fontes, usa a equivalente do sistema e ajusta o espaçamento entre letras para manter as mesmas quebras de linha.

Essa abordagem preserva o visual do PDF e funciona inclusive quando a estrutura interna do arquivo é irregular. Ela não reescreve os objetos internos do PDF original.

## Exportações

### PDF

O botão **PDF** gera o arquivo diretamente no navegador (com [pdf-lib](https://pdf-lib.js.org)), **sem transformar as páginas em imagem**:

- páginas que não foram mexidas são copiadas do PDF original, como estão;
- páginas editadas (ou que receberam linhas de outra página) são remontadas a partir do conteúdo original: vetores, imagens e o texto que sobrou continuam sendo os objetos originais, cada trecho uma vez só, sem texto escondido por baixo;
- o texto editado e as caixas de texto saem como **texto real**, palavra por palavra na posição exata da tela, com as fontes incluídas embutidas (só os caracteres usados);
- imagens, figuras soltas, coberturas e realces mantêm posição, tamanho, rotação e transparência;
- as páginas A4 criadas no editor também saem com texto.

Com isso o arquivo pode ser lido, pesquisado e corrigido automaticamente por outros programas (inclusive IAs). Se algo der errado na montagem, o editor avisa e usa a exportação antiga, em imagem.

### HTML

O botão **HTML** cria um único arquivo `.html` que contém:

- as páginas do PDF convertidas em imagens incorporadas;
- a camada de texto pesquisável;
- os elementos adicionados;
- os textos das páginas A4 como HTML real;
- um botão para imprimir ou salvar novamente como PDF.

Não é necessário manter uma pasta de imagens junto do HTML exportado.

### Projeto editável

O botão **Salvar projeto** gera um arquivo:

```text
nome-do-documento.natural-pdf.json
```

Esse arquivo contém as páginas, edições, imagens e, quando aplicável, o PDF original incorporado. Use **Abrir projeto** para continuar a edição.

## Salvamento automático

O editor salva a sessão no IndexedDB do navegador. Ao reabrir o site, aparece a opção de restaurar a última sessão.

Os dados são processados localmente. O projeto não possui backend e não envia o PDF para um servidor.

## Estrutura

```text
natural_pdf_editor/
├── index.html
├── styles.css
├── app.js
├── pdf-vector.js   (leitura e filtragem do conteúdo das páginas originais)
├── .nojekyll
├── iniciar-windows.bat
├── iniciar.sh
└── vendor/
    ├── pdf.min.js
    ├── pdf.worker.min.js
    ├── html2canvas.min.js
    ├── jspdf.umd.min.js
    ├── jszip.min.js
    ├── pdf-lib.min.js
    ├── fontkit.umd.min.js
    ├── cmaps/
    ├── standard_fonts/
    ├── fonts/          (Noto Serif, Noto Serif Display, Inter e DejaVu em WOFF2)
    ├── fonts-ttf/      (as mesmas fontes em TTF, para embutir no PDF exportado)
    └── licenses/
```

## Bibliotecas incluídas

- Mozilla PDF.js
- pdf-lib e @pdf-lib/fontkit
- html2canvas
- jsPDF
- JSZip

As licenças estão na pasta `vendor/licenses`.

## Limitações relevantes

- PDFs digitalizados como imagem não possuem texto original selecionável; ainda é possível cobrir áreas e inserir novos textos.
- O projeto não executa OCR.
- A edição de texto existente é uma substituição visual, não uma alteração semântica do objeto textual original.
- PDFs com muitas páginas podem levar alguns minutos para exportar.
- O HTML exportado usa imagens das páginas com uma camada de texto invisível; para um arquivo com texto real, use o PDF.
- Links e anotações das páginas remontadas não são mantidos (nas páginas não mexidas, sim).
- Números de página impressos no PDF não são renumerados quando uma página nova é inserida antes de uma seção.
- Rótulos com letras espaçadas e textos dentro de desenhos não são editáveis (continuam texto no PDF exportado); cabeçalho e rodapé não são editáveis como texto.
- A detecção de figuras procura imagens e desenhos com curvas; quadros cheios de texto (tabelas, caixas de destaque) continuam sendo texto.
- No celular não há "selecionar e digitar por cima" com o teclado virtual: toque no texto para editar o bloco e use a seleção dentro dele.
