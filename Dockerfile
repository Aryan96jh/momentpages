FROM node:20-alpine
WORKDIR /app
COPY package.json server.js index.html ./
RUN mkdir -p data uploads
EXPOSE 4173
CMD ["node", "server.js"]
