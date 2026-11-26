# Validação das correções do relatório demonstrativo

Consulta em 24/11/2026 do documento "Correções do relatório demonstrativo" (03/11/2026). Leitura documental para implementação; não homologa lote nem consolida a legislação. Implementado em `dist/urban-rules.js` e `dist/urban-ui.js`.

| # | Item | Resultado | O que entrou no produto |
|---|---|---|---|
| 1 | Índice de aproveitamento | **Básico 1,0 confirmado** (LUOS, art. 53, parágrafo 1º). **Máximos 6/4/2 não confirmados no texto sancionado**: só na minuta de 06/2022, art. 50. Na minuta a MBD é 0,5, e não 1,0. A LC 171/2025 alterou mapas e outros artigos, sem novos índices | Básico 1,0; máximo por macrozona informada, marcado como fonte secundária. Sem macrozona ou em MBD, limita ao básico. Outorga sempre pendente |
| 2 | Vagas | **Confirmado**: LC 169/2024, Anexo V; arredonda para cima (LUOS, art. 89, parágrafo 4º); ZCS-1 a 4 dispensadas (art. 88). Flat é hotelaria: 1 a cada 4 quartos | Mínimo legal e regra de produto (1 por unidade). A geometria de 4, 8 ou 10 vagas depende de planta e não foi confirmada |
| 3 | Notas B e C | **Confirmado, com complemento**: a nota B tem duas faixas. Até 3 pavimentos: TO 50%, fundos 2 m. Até 4 (+ cobertura-terraço): TO 55%, fundos 3 m. TAP 5% e lateral 1,50 m em ambas | Cenário automático e comparação no relatório |
| 4 | Elevador, gerador e lâmina | **Elevador e gerador confirmados** acima de 4 pavimentos (LC 155/2023; HIS acima de 5). A lâmina de 5,00 m é **premissa**, e só o 6º pavimento (4,80 m) fica abaixo; o 5º tem 5,40 m | Obrigação e custo editável; lâmina estreita não recebe unidade |
| 5 | Orla | **Conclusão confirmada, fundamento corrigido**: o TJPB declarou o art. 62 inconstitucional. A MP 82/2025, de 18/12/2025, que o revogava, foi **arquivada em 12/08/2026** no SAPL. Em 23/11/2026 a imprensa ainda relata ausência de regra; o PLC 31/2026 é projeto | "Altura em revisão especial"; faixa não verificada também cai em revisão |
| 6 | Permeabilidade | **Confirmado**: ZH-1 10%, nota B 5%; ZH-2 e ZH-3 5%; ZH-4 e ZH-5 15% | TAP por zona |
| 7 | Núcleo e balanço | Balanço de 0,50 m a partir do 2º pavimento **confirmado** no Código de Obras, art. 222 (compilação antiga). Núcleos de 20 e 37,4 m² são **premissas** de calibração | Núcleo fixo e balanço só na fachada frontal |
| 8 | Uso | **Confirmado**: Anexo III | Situação por produto; sem via, fica pendente |
| 9 | Financeiro | RET 4% e ITBI 3% em fontes não oficiais. Selic 13,75% desde 05/11/2026. Demais percentuais são premissas | Residual estático e a valor presente, com premissas editáveis. O fluxo (6 + 24 meses, 40% na obra) é premissa deste produto |

## Ajustes de leitura do documento

- Os 532 m² acima do básico tratam 892 m² como computáveis. O art. 55 da LUOS exclui garagem e circulação vertical; o excedente real é menor. O produto mantém a leitura conservadora e declara isso.
- O uso do recuo frontal para vagas (art. 89, parágrafo 2º) é tolerado para comércio, serviço e indústria. "4 vagas com acesso direto pela rua" em H3 precisa de confirmação.
- A fórmula da outorga (PL 181/2023) não foi localizada e não foi implementada.

## Pendências de fonte

Texto sancionado da LC 164/2024 (arquivo acima do limite do leitor), mapas e camadas GIS, Lei 10.931/2004 e transição da reforma tributária, CUB (valores não usados) e projetos usados na calibração.

## Fontes

- [LC 169/2024, Anexos III a V](https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2025/01/LC169-2024_AlteraLUOS.pdf), páginas 3 a 7, lidas como imagem
- [LC 166/2024, LUOS](https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2024/05/LC-166-2024-Lei-de-Uso-e-Ocupacao-do-Solo-LUOS-versao-D.O.pdf), texto com OCR
- [LC 155/2023](https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2024/04/Lei-Complementar-no-155.23-Alteracao-COE-exigencia-elevador.pdf), [Código de Obras](https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2025/03/Lei-Complementar-n.%C2%B0-1.347-1971-Codigo-de-Obras.pdf)
- [LC 171/2025](https://sapl.joaopessoa.pb.leg.br/norma/22012), [minuta do Plano Diretor, 06/2022](https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2022/06/115_2022.06.01_PDM-1-1.pdf)
- [MP 82/2025, tramitação](https://sapl.joaopessoa.pb.leg.br/materia/194947/tramitacao), [CRECI-PB, 23/11/2026](https://creci-pb.gov.br/lei-do-gabarito-creci-pb-cobra-agilidade-em-nova-regra-para-a-orla-de-joao-pessoa/)
- [ITBI](https://paraibabusiness.com.br/apartamento-de-r-500-mil-tem-itbi-de-r-15-mil-em-joao-pessoa/), [RET](https://planning.com.br/ret-regime-tributacao-incorporadoras/), [preços pedidos](https://acorridadosbairros.com.br/pb/joao-pessoa/apartamentos/)

## Premissas de arquitetura (26/11/2026)

Revisão a pedido de arquiteto sênior, implementada em `dist/urban-rules.js`. **Todos os valores abaixo são premissas de mercado, não lei**: servem para estimar o programa e devem ser substituídos pelo projeto quando houver. A única regra legal desta seção é a exceção de elevador em HIS (LC 155/2023), já registrada no item 4.

| Premissa | Valor | Observação |
|---|---|---|
| Eficiência por tipologia | privativa = menor entre (laje − núcleo − circulação) e laje × eficiência do produto | Varanda soma à privativa. Eficiência vem de `config.efficiency` |
| Núcleo (escada, elevador, shafts) | 22 m² até 4 pavimentos efetivos; 42 m² de 5 a 12; 60 m² acima de 12 | Substitui 20 e 37,4 m² |
| Circulação horizontal | 2 m² por unidade quando o andar tem 4 ou mais unidades | Unidades estimadas por floor(laje ÷ área da unidade) |
| Lâmina mínima | 8,00 m | Substitui 5,00 m. No lote-teste 12 × 30 m, os pavimentos 4 a 6 (6,0; 5,4; 4,8 m) deixam de receber unidades |
| Vaga no térreo | 25 m² por vaga, com manobra | Remove a regra de 15 m² para lotes até 15 m de testada |
| Reserva técnica do térreo | 20% da laje do térreo | Guarita, medidores, lixo e lazer; não recebe unidades nem vagas |
| Pé-direito (piso a piso) | térreo 4,0 m (Misto 4,8 m); residencial 2,95 m; Comercial 3,6 m; coroamento de 4,0 m acima da última laje | `floorHeights` e `totalHeight`; ainda não usados no cálculo da altura |
| Elevador em HIS | exigido acima de 5 pavimentos (demais usos, acima de 4) | Lei (LC 155/2023); parâmetro `his` opcional |
| Custo pelo CUB | CUB × 1,4 | Multiplicador cobre fundação, elevadores, projetos e BDI, que não estão no CUB. Não substitui o custo informado |
| CUB-PB, dez/2025 (R$/m²) | R8-N 1.859,77; R16-N 1.639,59; R8-A 2.433,35; PP-4-N 1.973,64; PIS 1.080,73; CSL-8-N 1.629,86; CSL-16-N 2.192,33 | [Sinduscon-JP](https://sindusconjp.com.br/wp-content/uploads/2026/01/2025-12-Tabela-CUB-m2-variacao-percentualPublicado.pdf). Leitura por extração de texto do PDF: conferir na tabela publicada |
| Vagas por unidade (produto) | alto padrão 2; médio 1; compacto 0,5; MCMV até 1 | Substitui 1 vaga por UH quando informado em `premises.parkingPerUnit`; nunca abaixo do mínimo legal |

Tipologias (`TYPOLOGIES`): alto padrão (H3, 180 m², 80%, 1–2 por andar, R8-A); médio (H3, 70 m², 76%, 2–4, R8-N); compacto/studio (H3, 32 m², 72%, 6–10, R16-N); MCMV/HIS (H3, 45 m², 80%, 4–8, PIS); salas (Comercial, 40 m², 72%, CSL-8-N); flats (Flats, 30 m², 68%, CSL-16-N). Áreas, eficiências e unidades por andar são referências de mercado, não exigências.
