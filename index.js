import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8000;

//middleware
app.use(express.json());
app.use(cors());

const client = new MongoClient(
  `mongodb://${process.env.MONGODB_USER}:${process.env.MONGODB_PASSWORD}@ac-s9czkmo-shard-00-00.fpfogru.mongodb.net:27017,ac-s9czkmo-shard-00-01.fpfogru.mongodb.net:27017,ac-s9czkmo-shard-00-02.fpfogru.mongodb.net:27017/?ssl=true&replicaSet=atlas-gsxkv2-shard-0&authSource=admin`,
);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();

const database = connectedClient.db("weddingPlan");
const users = database.collection("user");
const services = database.collection("services");

app.get("/users", async (req, res) => {
   const cursor = users.find({});
   const result = await cursor.toArray();
   res.send(result);
});



app.get("/services", async (req, res) => {
   const cursor = services.find({});
   const result = await cursor.toArray();
   res.send(result);
});

app.delete("/services/:id", async (req, res) => {
  const id = req.params.id;
  const query = { _id: new ObjectId(id) };
  const result = await services.deleteOne(query);
  res.send(result);
});



app.get("/", (req, res) => {
  res.send("Hello, World!");
});

app.listen(PORT, () => {
  console.log(`Server is running on at ${PORT}`);
});




export default app;