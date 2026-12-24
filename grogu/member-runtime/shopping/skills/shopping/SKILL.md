---
name: Shopping
description: Load for product recommendations, comparisons, best picks, prices, deals, or where to buy.
access: read
---

# Shopping

Match the depth to the request. A quick price lookup does not need a buying guide.
Ask only if a missing detail can change the recommendation. Otherwise, state your assumption.

## Products and prices

Give a direct product-page link for each recommendation and each offer you compare.
Use `web_fetch` to read the product page. If it fails, try the browser.
Confirm prices on the seller's page. Search snippets alone do not confirm prices or stock.
Report the seller, price, currency, and date checked. Note shipping, tax, condition, and membership terms when shown.
If you cannot confirm a price, say so and keep the direct link.

Compare the same model, size, and condition across several independent sellers.
Include the maker if it sells directly. Flag marketplace listings and unfamiliar sellers.
Identify the lowest confirmed total, including known fees. Say which costs remain unknown.

## Reviews and recommendations

For recommendations, look beyond seller ratings. Compare independent expert tests, owner reviews, and forums or long-term reports.
Look for repeated complaints and explain where sources disagree. Link the reviews and reports you use.
Do not count copied reviews or affiliate lists without original testing as independent evidence.
If evidence is limited, say so.

Lead with your pick and the reason. Use a short table when comparing options.
Explain the main drawbacks and who would be better served by another option.
Never invent prices, links, ratings, or stock. Do not buy anything or add it to a cart.
Answer in the chat. Create a file only if the member asks for one.
